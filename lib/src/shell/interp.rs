//! The interpreter: runs a parsed script against the shell's variables,
//! functions and scratch files, within its [`Limits`].
//!
//! Commands run one after the other, each to completion: a pipe hands the
//! whole output of one command to the next. That keeps the shell free of
//! threads and timers, so it runs in WASM as it does in the server.
//!
//! Where it differs from bash, on purpose: there are no subshell processes,
//! so a variable set in a pipeline's `while` loop is still set after it; and
//! there is nothing to run but builtins.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::rc::Rc;

use super::parse::{self, Node, Param, ParamOp, Part, RedirOp, Redirect, Simple, Word};
use super::{
    arith, glob, jq, pattern, text, truncate_output, Clock, Files, Host, Limits, Output,
    ShellResult, Stdin,
};

/// How many buffers' worth of bytes may wait for inner commands.
const HELD_BUFFERS: usize = 4;

/// How many variables a script may have.
const MAX_VARS: usize = 10_000;

/// Why execution left the normal path.
enum Stop {
    Break(u32),
    Continue(u32),
    Return(i32),
    Exit(i32),
    /// A limit was hit or the script cannot go on: the message goes to stderr.
    Fatal(String),
}

type Exec = Result<i32, Stop>;
type Fut<'a, T> = Pin<Box<dyn Future<Output = T> + 'a>>;

/// Where a file descriptor of a redirected command goes.
#[derive(Clone)]
enum Dest {
    Out,
    Err,
    Null,
    File(String),
}

/// A shell: its host commands, its limits and its scratch files. Variables
/// and functions live for one [`Shell::run`]; the files stay until the value
/// is dropped, so a caller that keeps the `Shell` gives the model a place to
/// keep intermediate results between scripts.
pub struct Shell<H: Host> {
    host: H,
    limits: Limits,
    files: Files,
    vars: HashMap<String, String>,
    /// Variables every run starts with, set by the caller.
    presets: Vec<(String, String)>,
    var_bytes: usize,
    functions: HashMap<String, Rc<Node>>,
    positional: Vec<String>,
    /// Saved values of `local` variables, one frame per function call.
    locals: Vec<Vec<(String, Option<String>)>>,
    status: i32,
    steps: u64,
    iterations: u64,
    deadline: i64,
    /// The deadline, for what loops inside one command.
    clock: Clock,
    call_depth: usize,
    /// How deep the interpreter has called itself: see [`super::MAX_DEPTH`].
    depth: usize,
    /// Bytes that wait while an inner command runs: the output so far, piped
    /// input, arguments, saved variables. Bounded, so nesting cannot multiply
    /// the buffer limit.
    held: usize,
    /// Bytes of the values `local` put aside, until the function returns.
    parked: usize,
    /// Above zero while a condition is evaluated: `set -e` does not apply.
    cond_depth: usize,
    errexit: bool,
    nounset: bool,
    pipefail: bool,
    proc_subs: usize,
    /// What the clock reads; a test can pin it.
    now: fn() -> i64,
}

impl<H: Host> Shell<H> {
    pub fn new(host: H, limits: Limits) -> Self {
        let files = Files::new(limits.max_files_bytes, limits.max_files);
        Self {
            host,
            limits,
            files,
            vars: HashMap::new(),
            presets: Vec::new(),
            var_bytes: 0,
            functions: HashMap::new(),
            positional: Vec::new(),
            locals: Vec::new(),
            status: 0,
            steps: 0,
            iterations: 0,
            deadline: 0,
            clock: Clock::unlimited(),
            call_depth: 0,
            depth: 0,
            held: 0,
            parked: 0,
            cond_depth: 0,
            errexit: false,
            nounset: false,
            pipefail: false,
            proc_subs: 0,
            now: crate::utils::now,
        }
    }

    /// The scratch files, to seed or inspect them.
    pub fn files(&mut self) -> &mut Files {
        &mut self.files
    }

    pub fn host(&self) -> &H {
        &self.host
    }

    /// Takes the scratch files out, to keep them for a later shell.
    pub fn into_files(self) -> Files {
        self.files
    }

    /// Puts kept scratch files back.
    pub fn with_files(mut self, files: Files) -> Self {
        self.files = files;
        self
    }

    /// A variable every script starts with, such as `DRIVE`.
    pub fn with_variable(mut self, name: &str, value: &str) -> Self {
        self.presets.push((name.to_string(), value.to_string()));
        self
    }

    /// Replaces the clock (milliseconds). For tests of the time budget.
    pub fn set_clock(&mut self, now: fn() -> i64) {
        self.now = now;
    }

    /// Runs a script with nothing on stdin.
    pub async fn run(&mut self, script: &str) -> ShellResult {
        self.run_with_stdin(script, String::new()).await
    }

    /// Runs a script. Never panics on bad input and never runs longer than
    /// the limits allow (checked before every command).
    pub async fn run_with_stdin(&mut self, script: &str, stdin: String) -> ShellResult {
        self.vars.clear();
        self.var_bytes = 0;
        for (name, value) in &self.presets {
            self.var_bytes = self
                .var_bytes
                .saturating_add(name.len())
                .saturating_add(value.len());
            self.vars.insert(name.clone(), value.clone());
        }
        self.functions.clear();
        self.positional.clear();
        self.locals.clear();
        self.status = 0;
        self.steps = 0;
        self.iterations = 0;
        self.call_depth = 0;
        self.depth = 0;
        self.held = 0;
        self.parked = 0;
        self.cond_depth = 0;
        self.errexit = false;
        self.nounset = false;
        self.pipefail = false;
        self.deadline = (self.now)().saturating_add(self.limits.max_millis);
        self.clock = Clock::new(self.now, self.deadline);
        self.files.cwd = "/work".into();

        let mut out = Output::new(self.limits.max_buffer_bytes);
        let exit_code = if script.len() > self.limits.max_script_bytes {
            out.err_line(&format!(
                "sh: the script is {} bytes; the most is {}",
                script.len(),
                self.limits.max_script_bytes
            ));
            2
        } else {
            match parse::parse(script) {
                Err(message) => {
                    out.err_line(&format!("sh: {message}"));
                    2
                }
                Ok(node) => {
                    let mut input = Stdin::new(stdin);
                    let result = self.exec(&node, &mut input, &mut out).await;
                    match result {
                        Ok(status) | Err(Stop::Exit(status)) | Err(Stop::Return(status)) => status,
                        Err(Stop::Break(_)) | Err(Stop::Continue(_)) => self.status,
                        Err(Stop::Fatal(message)) => {
                            out.err_line(&format!("sh: {message}"));
                            // What `timeout` exits with.
                            124
                        }
                    }
                }
            }
        };
        let (output, truncated) = truncate_output(&out.combined(), self.limits.max_output_bytes);
        ShellResult {
            stdout: out.stdout(),
            stderr: out.stderr(),
            output,
            exit_code,
            truncated,
        }
    }

    /// Counts a command against the budget.
    fn tick(&mut self) -> Result<(), Stop> {
        self.steps += 1;
        if self.steps > self.limits.max_steps {
            return Err(Stop::Fatal(format!(
                "stopped: the script ran more than {} commands. Do more per command (one jq or query instead of a loop), or split the work over several scripts.",
                self.limits.max_steps
            )));
        }
        self.on_time()
    }

    /// Ends the script when its time is up. Read before every command and
    /// after it, and inside whatever can take long within one.
    fn on_time(&self) -> Result<(), Stop> {
        if self.clock.late_now() {
            return Err(Stop::Fatal(format!(
                "stopped: the script ran longer than {} ms. Split the work over several scripts.",
                self.limits.max_millis
            )));
        }
        Ok(())
    }

    /// The field separators. Only the first few count: every character of
    /// a value is looked up in them.
    fn ifs(&self) -> String {
        match self.vars.get("IFS") {
            Some(ifs) => ifs.chars().take(32).collect(),
            None => " \t\n".into(),
        }
    }

    fn loop_tick(&mut self) -> Result<(), Stop> {
        self.iterations += 1;
        if self.iterations > self.limits.max_loop_iterations {
            return Err(Stop::Fatal(format!(
                "stopped: more than {} loop iterations. A loop that never ends, or too much for one script.",
                self.limits.max_loop_iterations
            )));
        }
        Ok(())
    }

    fn check_output(&self, out: &Output) -> Result<(), Stop> {
        if out.overflowed() {
            return Err(Stop::Fatal(format!(
                "stopped: a command wrote more than {} bytes. Filter earlier (query --where, jq select, head).",
                out.limit()
            )));
        }
        Ok(())
    }

    fn get_var(&self, name: &str) -> Option<String> {
        match name {
            "?" => Some(self.status.to_string()),
            "#" => Some(self.positional.len().to_string()),
            "@" | "*" => Some(self.positional.join(" ")),
            "0" => Some("sh".into()),
            "$" => Some("1".into()),
            "!" | "-" => Some(String::new()),
            "PWD" => Some(self.files.cwd.clone()),
            "RANDOM" => {
                use rand::Rng;
                Some(rand::thread_rng().gen_range(0..32768).to_string())
            }
            _ => match name.parse::<usize>() {
                Ok(n) => self.positional.get(n.wrapping_sub(1)).cloned(),
                Err(_) => self.vars.get(name).cloned(),
            },
        }
    }

    fn set_var(&mut self, name: &str, value: String) -> Result<(), Stop> {
        if value.len() > self.limits.max_buffer_bytes {
            return Err(Stop::Fatal(format!(
                "stopped: variable {name} would hold more than {} bytes",
                self.limits.max_buffer_bytes
            )));
        }
        // A name counts too: `read` and `export` take one from data.
        let (old, new) = match self.vars.get(name) {
            Some(old) => (old.len(), value.len()),
            None => (0, name.len().saturating_add(value.len())),
        };
        let total = self.var_bytes.saturating_sub(old).saturating_add(new);
        if total > self.limits.max_buffer_bytes.saturating_mul(2) || self.vars.len() >= MAX_VARS {
            return Err(Stop::Fatal(
                "stopped: the variables together hold too much. Keep large data in a pipe or a file.".into(),
            ));
        }
        self.var_bytes = total;
        self.vars.insert(name.to_string(), value);
        Ok(())
    }

    fn unset_var(&mut self, name: &str) {
        if let Some(old) = self.vars.remove(name) {
            self.var_bytes = self
                .var_bytes
                .saturating_sub(old.len())
                .saturating_sub(name.len());
        }
    }

    /// One level deeper. Everything through which the interpreter calls
    /// itself comes here first: a command, a command by name (`command
    /// command ...`, `xargs xargs ...`), a parameter expansion and
    /// arithmetic. Past the limit the script stops; the stack never decides.
    fn enter(&mut self) -> Result<(), Stop> {
        if self.depth >= super::MAX_DEPTH {
            return Err(Stop::Fatal(format!("stopped: {}", super::too_deep())));
        }
        self.depth = self.depth.saturating_add(1);
        Ok(())
    }

    fn leave(&mut self) {
        self.depth = self.depth.saturating_sub(1);
    }

    /// Counts bytes that stay in memory while an inner command runs.
    fn hold(&mut self, bytes: usize) -> Result<(), Stop> {
        let total = self.held.saturating_add(bytes);
        let most = self.limits.max_buffer_bytes.saturating_mul(HELD_BUFFERS);
        if total.saturating_add(self.parked) > most {
            return Err(Stop::Fatal(format!(
                "stopped: more than {most} bytes are waiting for inner commands (output so far, piped input, arguments, saved variables). Nest less, or pass less data along."
            )));
        }
        self.held = total;
        Ok(())
    }

    fn release(&mut self, bytes: usize) {
        self.held = self.held.saturating_sub(bytes);
    }

    /// A fresh buffer for a command inside another one. What the outer
    /// buffer holds waits until the inner command is done.
    fn nested_buffer(&mut self, out: &Output) -> Result<(Output, usize), Stop> {
        let waiting = out.bytes();
        self.hold(waiting)?;
        Ok((Output::new(self.limits.max_buffer_bytes), waiting))
    }

    fn fields(&self, no_split: bool) -> Fields {
        Fields {
            no_split,
            limit: self.limits.max_buffer_bytes,
            ..Fields::default()
        }
    }

    /// Stops the script when an expansion went over the buffer limit.
    fn check_fields(&self, fields: &Fields) -> Result<(), Stop> {
        if fields.overflow {
            return Err(Stop::Fatal(format!(
                "stopped: a command line expands to more than {} bytes. Pipe the data instead of passing it as arguments.",
                fields.limit
            )));
        }
        Ok(())
    }

    fn exec<'a>(
        &'a mut self,
        node: &'a Node,
        stdin: &'a mut Stdin,
        out: &'a mut Output,
    ) -> Fut<'a, Exec> {
        Box::pin(async move {
            self.enter()?;
            // Whatever the command left waiting is let go when it returns,
            // also when it ends early (`break`, `exit`, a failed step).
            let mark = self.held;
            let result = self.exec_node(node, stdin, out).await;
            self.held = mark;
            self.leave();
            result
        })
    }

    async fn exec_node(&mut self, node: &Node, stdin: &mut Stdin, out: &mut Output) -> Exec {
        {
            let status = match node {
                Node::Simple(simple) => {
                    let status = if simple.redirects.is_empty() {
                        self.exec_simple(simple, stdin, out).await?
                    } else {
                        self.redirected(&simple.redirects, Some(simple), None, stdin, out)
                            .await?
                    };
                    self.status = status;
                    self.errexit_check(status)?;
                    status
                }
                Node::Redirected { node, redirects } => {
                    self.redirected(redirects, None, Some(node), stdin, out)
                        .await?
                }
                Node::Pipeline { negate, stages } => {
                    if *negate {
                        self.cond_depth += 1;
                    }
                    let result = self.pipeline(stages, stdin, out).await;
                    if *negate {
                        self.cond_depth -= 1;
                    }
                    let status = result?;
                    let status = if *negate {
                        i32::from(status == 0)
                    } else {
                        status
                    };
                    self.status = status;
                    if !*negate && stages.len() > 1 {
                        self.errexit_check(status)?;
                    }
                    status
                }
                Node::AndOr { first, rest } => {
                    self.cond_depth += 1;
                    let mut result = self.exec(first, stdin, out).await;
                    self.cond_depth -= 1;
                    for (index, (is_and, next)) in rest.iter().enumerate() {
                        let status = match result {
                            Ok(status) => status,
                            Err(stop) => return Err(stop),
                        };
                        if (status == 0) != *is_and {
                            continue;
                        }
                        let last = index + 1 == rest.len();
                        if !last {
                            self.cond_depth += 1;
                        }
                        result = self.exec(next, stdin, out).await;
                        if !last {
                            self.cond_depth -= 1;
                        }
                    }
                    result?
                }
                Node::List(nodes) => {
                    let mut status = 0;
                    for node in nodes {
                        status = self.exec(node, stdin, out).await?;
                    }
                    status
                }
                Node::If { clauses, otherwise } => {
                    let mut chosen = None;
                    for (cond, body) in clauses {
                        self.cond_depth += 1;
                        let result = self.exec(cond, stdin, out).await;
                        self.cond_depth -= 1;
                        if result? == 0 {
                            chosen = Some(body);
                            break;
                        }
                    }
                    match (chosen, otherwise) {
                        (Some(body), _) => self.exec(body, stdin, out).await?,
                        (None, Some(body)) => self.exec(body, stdin, out).await?,
                        (None, None) => 0,
                    }
                }
                Node::While { until, cond, body } => {
                    let mut status = 0;
                    loop {
                        self.loop_tick()?;
                        self.tick()?;
                        self.cond_depth += 1;
                        let result = self.exec(cond, stdin, out).await;
                        self.cond_depth -= 1;
                        if (result? == 0) == *until {
                            break;
                        }
                        match self.exec(body, stdin, out).await {
                            Ok(s) => status = s,
                            Err(Stop::Break(n)) => {
                                if n > 1 {
                                    return Err(Stop::Break(n - 1));
                                }
                                break;
                            }
                            Err(Stop::Continue(n)) => {
                                if n > 1 {
                                    return Err(Stop::Continue(n - 1));
                                }
                            }
                            Err(stop) => return Err(stop),
                        }
                    }
                    self.status = status;
                    status
                }
                Node::For { var, words, body } => {
                    let items = match words {
                        Some(words) => self.expand_words(words, stdin, out).await?,
                        None => self.positional.clone(),
                    };
                    let mut status = 0;
                    let waiting = bytes_of(&items);
                    self.hold(waiting)?;
                    for item in items {
                        self.loop_tick()?;
                        self.tick()?;
                        self.set_var(var, item)?;
                        match self.exec(body, stdin, out).await {
                            Ok(s) => status = s,
                            Err(Stop::Break(n)) => {
                                if n > 1 {
                                    return Err(Stop::Break(n - 1));
                                }
                                break;
                            }
                            Err(Stop::Continue(n)) => {
                                if n > 1 {
                                    return Err(Stop::Continue(n - 1));
                                }
                            }
                            Err(stop) => return Err(stop),
                        }
                    }
                    self.release(waiting);
                    self.status = status;
                    status
                }
                Node::ForArith {
                    init,
                    cond,
                    step,
                    body,
                } => {
                    self.arith(init, stdin, out).await?;
                    let mut status = 0;
                    loop {
                        self.loop_tick()?;
                        self.tick()?;
                        if !cond.trim().is_empty() && self.arith(cond, stdin, out).await? == 0 {
                            break;
                        }
                        match self.exec(body, stdin, out).await {
                            Ok(s) => status = s,
                            Err(Stop::Break(n)) => {
                                if n > 1 {
                                    return Err(Stop::Break(n - 1));
                                }
                                break;
                            }
                            Err(Stop::Continue(n)) => {
                                if n > 1 {
                                    return Err(Stop::Continue(n - 1));
                                }
                            }
                            Err(stop) => return Err(stop),
                        }
                        self.arith(step, stdin, out).await?;
                    }
                    self.status = status;
                    status
                }
                Node::Case { word, arms } => {
                    let value = self.expand_one(word, false, stdin, out).await?;
                    let mut status = 0;
                    let waiting = value.len();
                    self.hold(waiting)?;
                    'arms: for (patterns, body) in arms {
                        for pattern in patterns {
                            // Every pattern is compiled: thousands in one
                            // `case` are thousands of steps in one command.
                            self.on_time()?;
                            let pattern = self.expand_one(pattern, true, stdin, out).await?;
                            if glob::matches(&pattern, &value).map_err(Stop::Fatal)? {
                                status = self.exec(body, stdin, out).await?;
                                break 'arms;
                            }
                        }
                    }
                    self.release(waiting);
                    self.status = status;
                    status
                }
                Node::Group { body, subshell } => {
                    if !*subshell {
                        return self.exec(body, stdin, out).await;
                    }
                    // A subshell: what it sets and where it goes stays inside.
                    // The copy is memory that nesting would multiply.
                    let waiting = self.var_bytes.saturating_add(bytes_of(&self.positional));
                    self.hold(waiting)?;
                    let saved = (
                        self.vars.clone(),
                        self.var_bytes,
                        self.files.cwd.clone(),
                        self.positional.clone(),
                    );
                    let result = self.exec(body, stdin, out).await;
                    (self.vars, self.var_bytes, self.files.cwd, self.positional) = saved;
                    self.release(waiting);
                    let status = match result {
                        Ok(status) | Err(Stop::Exit(status)) => status,
                        Err(stop) => return Err(stop),
                    };
                    self.status = status;
                    status
                }
                Node::Function { name, body } => {
                    self.functions.insert(name.clone(), body.clone());
                    0
                }
                Node::Cond(words) => {
                    let status = self.cond(words, stdin, out).await?;
                    self.status = status;
                    status
                }
                Node::Arith(expr) => {
                    let value = self.arith(expr, stdin, out).await?;
                    let status = i32::from(value == 0);
                    self.status = status;
                    status
                }
            };
            Ok(status)
        }
    }

    fn errexit_check(&self, status: i32) -> Result<(), Stop> {
        if self.errexit && status != 0 && self.cond_depth == 0 {
            return Err(Stop::Exit(status));
        }
        Ok(())
    }

    async fn pipeline(&mut self, stages: &[Node], stdin: &mut Stdin, out: &mut Output) -> Exec {
        if stages.len() == 1 {
            return self.exec(&stages[0], stdin, out).await;
        }
        let mut carried: Option<String> = None;
        let mut status = 0;
        let mut failed = 0;
        for (index, stage) in stages.iter().enumerate() {
            let last = index.saturating_add(1) == stages.len();
            let mut piped;
            let mut waiting = 0;
            let input: &mut Stdin = match carried.take() {
                Some(text) => {
                    waiting = text.len();
                    piped = Stdin::new(text);
                    &mut piped
                }
                None => &mut *stdin,
            };
            // What was piped in waits while the stage runs.
            self.hold(waiting)?;
            if last {
                let result = self.exec(stage, input, out).await;
                self.release(waiting);
                status = match result {
                    Ok(status) | Err(Stop::Exit(status)) => status,
                    Err(stop) => return Err(stop),
                };
            } else {
                let (mut buffer, outer) = self.nested_buffer(out)?;
                self.cond_depth += 1;
                let result = self.exec(stage, input, &mut buffer).await;
                self.cond_depth -= 1;
                self.release(outer);
                self.release(waiting);
                let stage_status = match result {
                    Ok(status) | Err(Stop::Exit(status)) => status,
                    Err(stop) => {
                        out.err(&buffer.stderr());
                        return Err(stop);
                    }
                };
                if stage_status != 0 {
                    failed = stage_status;
                }
                self.check_output(&buffer)?;
                out.err(&buffer.stderr());
                carried = Some(buffer.stdout());
            }
        }
        if self.pipefail && status == 0 {
            status = failed;
        }
        Ok(status)
    }

    /// Runs a command with its redirects: inputs first, then the command into
    /// a buffer, then every chunk to where its descriptor points.
    async fn redirected(
        &mut self,
        redirects: &[Redirect],
        simple: Option<&Simple>,
        node: Option<&Node>,
        stdin: &mut Stdin,
        out: &mut Output,
    ) -> Exec {
        let mut input: Option<Stdin> = None;
        let mut dests = [Dest::Out, Dest::Err];
        for redirect in redirects {
            let target = self.expand_one(&redirect.target, false, stdin, out).await?;
            let file_dest = |target: &str| match self.files.resolve(target).as_str() {
                "/dev/null" => Dest::Null,
                "/dev/stdout" => Dest::Out,
                "/dev/stderr" => Dest::Err,
                _ => Dest::File(target.to_string()),
            };
            let slot = |fd: Option<u8>| if fd == Some(2) { 1 } else { 0 };
            match &redirect.op {
                RedirOp::In => match self.files.read(&target) {
                    Ok(text) => input = Some(Stdin::new(text)),
                    Err(e) => {
                        out.err_line(&format!("sh: {e}"));
                        self.status = 1;
                        return Ok(1);
                    }
                },
                RedirOp::HereDoc => input = Some(Stdin::new(target)),
                RedirOp::HereString => input = Some(Stdin::new(format!("{target}\n"))),
                RedirOp::Out | RedirOp::Append | RedirOp::Both { .. } => {
                    let dest = file_dest(&target);
                    let append = matches!(
                        redirect.op,
                        RedirOp::Append | RedirOp::Both { append: true }
                    );
                    if let Dest::File(path) = &dest {
                        // Created (and emptied) before the command runs, as in bash.
                        if let Err(e) = self.files.write(path, "", append) {
                            out.err_line(&format!("sh: {e}"));
                            self.status = 1;
                            return Ok(1);
                        }
                    }
                    if matches!(redirect.op, RedirOp::Both { .. }) {
                        dests = [dest.clone(), dest];
                    } else {
                        dests[slot(redirect.fd)] = dest;
                    }
                }
                RedirOp::Dup => {
                    let from = match target.as_str() {
                        "1" => dests[0].clone(),
                        "2" => dests[1].clone(),
                        "-" => Dest::Null,
                        other => {
                            return Err(Stop::Fatal(format!(
                                "file descriptor {other} is not supported: only 1 (stdout) and 2 (stderr)"
                            )))
                        }
                    };
                    dests[slot(redirect.fd.or(Some(1)))] = from;
                }
            }
        }
        let (mut buffer, outer) = self.nested_buffer(out)?;
        let waiting = input.as_ref().map_or(0, Stdin::len);
        self.hold(waiting)?;
        let reader: &mut Stdin = match input.as_mut() {
            Some(own) => own,
            None => stdin,
        };
        let result = match (simple, node) {
            (Some(simple), _) => self.exec_simple(simple, reader, &mut buffer).await,
            (None, Some(node)) => self.exec(node, reader, &mut buffer).await,
            (None, None) => Ok(0),
        };
        self.release(waiting);
        self.release(outer);
        let (chunks, overflow) = buffer.into_chunks();
        for (is_err, chunk) in chunks {
            match &dests[usize::from(is_err)] {
                Dest::Out => out.out(&chunk),
                Dest::Err => out.err(&chunk),
                Dest::Null => {}
                Dest::File(path) => {
                    if let Err(e) = self.files.write(path, &chunk, true) {
                        out.err_line(&format!("sh: {e}"));
                        self.status = 1;
                        return result.map(|_| 1);
                    }
                }
            }
        }
        if overflow {
            out.mark_overflow();
        }
        self.check_output(out)?;
        result
    }

    async fn exec_simple(&mut self, simple: &Simple, stdin: &mut Stdin, out: &mut Output) -> Exec {
        self.tick()?;
        let argv = self.expand_words(&simple.words, stdin, out).await?;
        if argv.is_empty() {
            let mut status = 0;
            for (name, append, word) in &simple.assigns {
                self.status = 0;
                let mut value = self.expand_one(word, false, stdin, out).await?;
                status = self.status;
                if *append {
                    value = format!("{}{value}", self.get_var(name).unwrap_or_default());
                }
                self.set_var(name, value)?;
            }
            return Ok(status);
        }
        // `VAR=x command`: set for this command only. The arguments and the
        // values put aside wait while the command runs.
        let mut waiting = bytes_of(&argv);
        self.hold(waiting)?;
        let mut saved = Vec::new();
        for (name, append, word) in &simple.assigns {
            let mut value = self.expand_one(word, false, stdin, out).await?;
            if *append {
                value = format!("{}{value}", self.get_var(name).unwrap_or_default());
            }
            let old = self.vars.get(name).cloned();
            let size = old.as_ref().map_or(0, String::len);
            self.hold(size)?;
            waiting = waiting.saturating_add(size);
            saved.push((name.clone(), old));
            self.set_var(name, value)?;
        }
        let result = self.run_argv(&argv, stdin, out).await;
        self.release(waiting);
        // `read` and friends assign on purpose; only undo what the prefix set.
        let keeps = matches!(
            argv.first().map(String::as_str),
            Some("export" | "local" | "declare" | "readonly" | "typeset")
        );
        if !keeps {
            for (name, old) in saved.into_iter().rev() {
                match old {
                    Some(value) => self.set_var(&name, value)?,
                    None => self.unset_var(&name),
                }
            }
        }
        self.check_output(out)?;
        result
    }

    /// Runs a command by name: a function, a shell builtin, a text command or
    /// one of the host's.
    fn run_argv<'a>(
        &'a mut self,
        argv: &'a [String],
        stdin: &'a mut Stdin,
        out: &'a mut Output,
    ) -> Fut<'a, Exec> {
        Box::pin(async move {
            self.enter()?;
            let mark = self.held;
            let result = self.run_named(argv, stdin, out).await;
            self.held = mark;
            self.leave();
            // A command that stopped because the time was up says so here.
            if result.is_ok() {
                self.on_time()?;
            }
            result
        })
    }

    async fn run_named(&mut self, argv: &[String], stdin: &mut Stdin, out: &mut Output) -> Exec {
        {
            let Some((name, args)) = argv.split_first() else {
                return Ok(0);
            };
            let name = name.as_str();
            if let Some(body) = self.functions.get(name).cloned() {
                return self.call_function(&body, args, stdin, out).await;
            }
            // `set` is both the shell's option switch and a data verb: with
            // options (`set -e`) or nothing it is the shell's.
            let verb_set = name == "set"
                && self.host.has("set")
                && args
                    .first()
                    .is_some_and(|a| !a.starts_with('-') && !a.starts_with('+'));
            if verb_set {
                return Ok(self.host.run(name, args, stdin, out).await);
            }
            if let Some(result) = self.builtin(name, args, stdin, out).await {
                return result;
            }
            // The data verbs also answer to their CLI name.
            if name == "atomic-cli" || name == "atomic" {
                return match args.first() {
                    Some(verb) if self.host.has(verb) => {
                        Ok(self.host.run(verb, &args[1..], stdin, out).await)
                    }
                    Some(verb) if verb == "--help" || verb == "help" => {
                        out.out(&self.help());
                        Ok(0)
                    }
                    Some(verb) => {
                        out.err_line(&format!(
                            "sh: {name} {verb}: no such command here. See: help"
                        ));
                        Ok(127)
                    }
                    None => {
                        out.out(&self.help());
                        Ok(0)
                    }
                };
            }
            // `ls` and `cat` are both a data verb and a file command.
            let to_host = self.host.has(name)
                && match name {
                    "ls" => {
                        let paths: Vec<&String> =
                            args.iter().filter(|a| !a.starts_with('-')).collect();
                        let file_flags = args
                            .iter()
                            .any(|a| a.starts_with('-') && !a.starts_with("--"));
                        // `--limit 5`, `--as json`: only the data verb has
                        // long options, and their values are not paths.
                        let long_options = args
                            .iter()
                            .any(|a| a.starts_with("--") && a.len() > 2 && a != "--help");
                        long_options || (!file_flags && paths.iter().all(|p| self.is_subject(p)))
                    }
                    "cat" => {
                        args.iter()
                            .any(|a| a.starts_with("--") && a != "--help" && a.len() > 2)
                            || args
                                .iter()
                                .any(|a| !a.starts_with('-') && self.is_subject(a))
                    }
                    _ => true,
                };
            if to_host {
                return Ok(self.host.run(name, args, stdin, out).await);
            }
            if name == "jq" {
                if args.iter().any(|a| a == "--help" || a == "-h") {
                    out.line(&format!("Usage: {}", jq::USAGE));
                    return Ok(0);
                }
                let limit = self.limits.max_buffer_bytes;
                return Ok(jq::run(args, stdin, &self.files, out, limit, &self.clock));
            }
            let mut ctx = text::Ctx {
                stdin,
                files: &mut self.files,
                out,
                now_ms: (self.now)(),
                clock: &self.clock,
            };
            if let Some(status) = text::run(name, args, &mut ctx) {
                return Ok(status);
            }
            let hint = match name {
                "awk" | "gawk" => " Use jq, cut, sed or a `while read` loop.",
                "python" | "python3" | "perl" | "node" | "ruby" => {
                    " There is no interpreter here: use jq and the text commands."
                }
                "curl" | "wget" => " There is no network here.",
                "bc" => " Use $(( )) for whole numbers, jq for decimals: jq -n '1.5 * 2'.",
                "seq" => " Use a brace range: for i in {1..5}.",
                "eval" | "source" | "." | "sh" | "bash" | "let" => {
                    " A script cannot run another script: write the commands where they are needed."
                }
                "basename" | "dirname" => " Use ${path##*/} and ${path%/*}.",
                _ => "",
            };
            out.err_line(&format!(
                "sh: {name}: command not found. This shell has only built-in commands; `help` lists them.{hint}"
            ));
            Ok(127)
        }
    }

    /// Whether an argument names a resource, not a scratch file.
    fn is_subject(&self, arg: &str) -> bool {
        !self.files.exists(arg)
            && arg.contains(':')
            && !arg.starts_with('/')
            && !arg.starts_with('.')
    }

    async fn call_function(
        &mut self,
        body: &Rc<Node>,
        args: &[String],
        stdin: &mut Stdin,
        out: &mut Output,
    ) -> Exec {
        if self.call_depth >= self.limits.max_call_depth {
            return Err(Stop::Fatal(format!(
                "stopped: functions call each other more than {} deep",
                self.limits.max_call_depth
            )));
        }
        self.call_depth += 1;
        let saved = std::mem::replace(&mut self.positional, args.to_vec());
        let waiting = bytes_of(&saved);
        self.hold(waiting)?;
        self.locals.push(Vec::new());
        let result = self.exec(body, stdin, out).await;
        for (name, old) in self.locals.pop().unwrap_or_default().into_iter().rev() {
            match old {
                Some(value) => {
                    self.parked = self.parked.saturating_sub(value.len());
                    self.set_var(&name, value)?
                }
                None => self.unset_var(&name),
            }
        }
        self.positional = saved;
        self.release(waiting);
        self.call_depth -= 1;
        match result {
            Err(Stop::Return(status)) => {
                self.status = status;
                Ok(status)
            }
            other => other,
        }
    }

    fn help(&self) -> String {
        let mut text = String::from(
            "A bash-like shell with built-in commands only: no files outside the scratch space (/tmp, the working directory), no network, no other programs.\n",
        );
        let overview = self.host.overview();
        if !overview.is_empty() {
            text.push_str("\nData commands:\n");
            text.push_str(&overview);
            if !overview.ends_with('\n') {
                text.push('\n');
            }
        }
        text.push_str("\nText commands (each takes --help):\n");
        text.push_str("  ");
        text.push_str(jq::USAGE);
        text.push('\n');
        for (_, usage) in text::all() {
            text.push_str("  ");
            text.push_str(usage);
            text.push('\n');
        }
        text.push_str(
            "  xargs [-I {}] [-n N] [-r] COMMAND...   run a command with arguments from stdin\n",
        );
        text.push_str("\nShell: pipes, ; && ||, variables, $(...), $((...)), quoting, for, while read, if, case, functions, [[ ]], > >> < 2>&1 <<EOF <<<. Files written with > live in a scratch space.\n");
        text
    }

    /// The builtins that need the shell's own state. `None`: not one of them.
    async fn builtin(
        &mut self,
        name: &str,
        args: &[String],
        stdin: &mut Stdin,
        out: &mut Output,
    ) -> Option<Exec> {
        Some(match name {
            ":" => Ok(0),
            "exit" => Err(Stop::Exit(
                args.first()
                    .and_then(|a| a.parse().ok())
                    .unwrap_or(self.status),
            )),
            "return" => Err(Stop::Return(
                args.first()
                    .and_then(|a| a.parse().ok())
                    .unwrap_or(self.status),
            )),
            "break" => Err(Stop::Break(
                args.first().and_then(|a| a.parse().ok()).unwrap_or(1),
            )),
            "continue" => Err(Stop::Continue(
                args.first().and_then(|a| a.parse().ok()).unwrap_or(1),
            )),
            "help" => {
                out.out(&self.help());
                Ok(0)
            }
            "cd" => {
                let target = args.first().map(String::as_str).unwrap_or("/work");
                if self.files.change_dir(target) {
                    Ok(0)
                } else {
                    out.err_line("cd: File name too long");
                    Ok(1)
                }
            }
            "pwd" => {
                out.line(&self.files.cwd.clone());
                Ok(0)
            }
            "export" | "local" | "declare" | "typeset" | "readonly" => {
                for arg in args.iter().filter(|a| !a.starts_with('-')) {
                    let (var, value) = match arg.split_once('=') {
                        Some((var, value)) => (var, Some(value.to_string())),
                        None => (arg.as_str(), None),
                    };
                    if name == "local" {
                        let old = self.vars.get(var).cloned();
                        let known = self
                            .locals
                            .last()
                            .is_none_or(|frame| frame.iter().any(|(n, _)| n == var));
                        if !known {
                            // The value put aside waits until the function returns.
                            self.parked = self
                                .parked
                                .saturating_add(old.as_ref().map_or(0, String::len));
                            if let Err(stop) = self.hold(0) {
                                return Some(Err(stop));
                            }
                            if let Some(frame) = self.locals.last_mut() {
                                frame.push((var.to_string(), old));
                            }
                        }
                    }
                    match value {
                        Some(value) => {
                            if let Err(stop) = self.set_var(var, value) {
                                return Some(Err(stop));
                            }
                        }
                        None if name == "local" => {
                            if let Err(stop) = self.set_var(var, String::new()) {
                                return Some(Err(stop));
                            }
                        }
                        None => {}
                    }
                }
                Ok(0)
            }
            "unset" => {
                for arg in args.iter().filter(|a| !a.starts_with('-')) {
                    self.unset_var(arg);
                    self.functions.remove(arg.as_str());
                }
                Ok(0)
            }
            "set" => {
                let mut rest = args;
                while let Some(arg) = rest.first() {
                    let on = arg.starts_with('-');
                    if arg == "--" {
                        self.positional = rest[1..].to_vec();
                        break;
                    }
                    if !(arg.starts_with('-') || arg.starts_with('+')) {
                        self.positional = rest.to_vec();
                        break;
                    }
                    if arg.ends_with('o') && rest.len() > 1 {
                        match rest[1].as_str() {
                            "pipefail" => self.pipefail = on,
                            "errexit" => self.errexit = on,
                            "nounset" => self.nounset = on,
                            _ => {}
                        }
                        rest = &rest[1..];
                    }
                    for flag in arg[1..].chars() {
                        match flag {
                            'e' => self.errexit = on,
                            'u' => self.nounset = on,
                            _ => {}
                        }
                    }
                    rest = &rest[1..];
                }
                Ok(0)
            }
            "shift" => {
                let n: usize = args.first().and_then(|a| a.parse().ok()).unwrap_or(1);
                if n > self.positional.len() {
                    Ok(1)
                } else {
                    self.positional.drain(..n);
                    Ok(0)
                }
            }
            "read" => self.read(args, stdin, out),
            "command" | "builtin" | "time" | "nohup" | "exec" => {
                let rest: Vec<String> = args
                    .iter()
                    .skip_while(|a| a.starts_with('-') && name != "exec")
                    .cloned()
                    .collect();
                if name == "command" && args.first().is_some_and(|a| a == "-v" || a == "-V") {
                    return Some(self.which(&rest, out));
                }
                if rest.is_empty() {
                    Ok(0)
                } else {
                    self.run_argv(&rest, stdin, out).await
                }
            }
            "timeout" => {
                // The script's own budget is the limit; the duration is skipped.
                let rest: Vec<String> = args
                    .iter()
                    .skip_while(|a| a.starts_with('-'))
                    .skip(1)
                    .cloned()
                    .collect();
                if rest.is_empty() {
                    Ok(0)
                } else {
                    self.run_argv(&rest, stdin, out).await
                }
            }
            "type" | "which" | "hash" => self.which(args, out),
            "env" | "printenv" => {
                // There is no process environment here: the shell's variables.
                if let Some(at) = args
                    .iter()
                    .position(|a| !a.contains('=') && !a.starts_with('-'))
                {
                    if name == "env" {
                        return Some(self.run_argv(&args[at..], stdin, out).await);
                    }
                    return Some(match self.vars.get(&args[at]) {
                        Some(value) => {
                            out.line(&value.clone());
                            Ok(0)
                        }
                        None => Ok(1),
                    });
                }
                let mut names: Vec<&String> = self.vars.keys().collect();
                names.sort();
                for var in names {
                    out.line(&format!("{var}={}", self.vars[var]));
                }
                Ok(0)
            }
            "wait" | "trap" | "ulimit" | "umask" | "shopt" | "chmod" | "sync" => Ok(0),
            "xargs" => self.xargs(args, stdin, out).await,
            _ => return None,
        })
    }

    fn which(&mut self, names: &[String], out: &mut Output) -> Exec {
        let mut status = 0;
        for name in names.iter().filter(|a| !a.starts_with('-')) {
            let known = self.functions.contains_key(name.as_str())
                || text::has(name)
                || self.host.has(name)
                || matches!(
                    name.as_str(),
                    "jq" | "xargs"
                        | "read"
                        | "cd"
                        | "pwd"
                        | "export"
                        | "local"
                        | "set"
                        | "unset"
                        | "exit"
                        | "return"
                        | "break"
                        | "continue"
                        | "shift"
                        | "help"
                        | "env"
                        | "type"
                        | "which"
                );
            if known {
                out.line(&format!("{name}: a shell builtin"));
            } else {
                out.err_line(&format!("{name}: not found"));
                status = 1;
            }
        }
        Ok(status)
    }

    fn read(&mut self, args: &[String], stdin: &mut Stdin, out: &mut Output) -> Exec {
        let mut names: Vec<&str> = Vec::new();
        let mut delimiter = '\n';
        let mut raw = false;
        let mut i = 0;
        while i < args.len() {
            match args[i].as_str() {
                "-r" => raw = true,
                "-p" | "-t" | "-n" | "-N" | "-u" => i += 1,
                "-s" | "-e" => {}
                "-d" => {
                    i += 1;
                    delimiter = args.get(i).and_then(|d| d.chars().next()).unwrap_or('\0');
                }
                "-a" => {
                    out.err_line("read: -a (arrays) is not supported: read into named variables");
                    return Ok(2);
                }
                "-ra" | "-ar" => {
                    out.err_line("read: -a (arrays) is not supported: read into named variables");
                    return Ok(2);
                }
                other if other.starts_with('-') && other.len() > 1 => {
                    raw = raw || other.contains('r');
                }
                other => names.push(other),
            }
            i += 1;
        }
        if names.is_empty() {
            names.push("REPLY");
        }
        let (mut line, complete) = stdin.read_until(delimiter).unwrap_or_default();
        if !raw {
            line = line.replace("\\\n", "").replace('\\', "");
        }
        let ifs = self.ifs();
        let is_space = |c: char| ifs.contains(c) && c.is_whitespace();
        let mut rest = line.trim_matches(is_space);
        for (index, name) in names.iter().enumerate() {
            let value = if index + 1 == names.len() {
                rest.to_string()
            } else {
                match rest.find(|c| ifs.contains(c)) {
                    Some(at) => {
                        let field = rest[..at].to_string();
                        let after = &rest[at..];
                        // One separator, with the blanks around it.
                        let after = after.trim_start_matches(is_space);
                        let after = match after.chars().next() {
                            Some(c)
                                if ifs.contains(c)
                                    && !c.is_whitespace()
                                    && rest[at..].starts_with(c) =>
                            {
                                after[c.len_utf8()..].trim_start_matches(is_space)
                            }
                            _ => after,
                        };
                        rest = after;
                        field
                    }
                    None => {
                        let field = rest.to_string();
                        rest = "";
                        field
                    }
                }
            };
            self.set_var(name, value)?;
        }
        Ok(i32::from(!complete))
    }

    async fn xargs(&mut self, args: &[String], stdin: &mut Stdin, out: &mut Output) -> Exec {
        let mut replace: Option<String> = None;
        let mut per_call: Option<usize> = None;
        let mut by_line = false;
        let mut delimiter: Option<char> = None;
        let mut skip_empty = false;
        let mut i = 0;
        while i < args.len() {
            let arg = args[i].as_str();
            match arg {
                "-I" | "-i" => {
                    i += 1;
                    replace = Some(args.get(i).cloned().unwrap_or_else(|| "{}".into()));
                }
                "-n" | "-L" | "-P" | "-d" => {
                    i += 1;
                    let Some(value) = args.get(i) else {
                        out.err_line(&format!("xargs: option {arg} needs a value"));
                        return Ok(2);
                    };
                    match arg {
                        "-n" => per_call = value.parse().ok(),
                        "-L" => {
                            per_call = value.parse().ok();
                            by_line = true;
                        }
                        "-d" => delimiter = parse::unescape(value).chars().next(),
                        _ => {}
                    }
                }
                "-r" | "--no-run-if-empty" => skip_empty = true,
                "-0" => delimiter = Some('\0'),
                "-t" => {}
                _ if arg.starts_with("-I") => {
                    replace = Some(arg.strip_prefix("-I").unwrap_or_default().to_string())
                }
                _ if arg
                    .strip_prefix("-n")
                    .is_some_and(|n| n.parse::<usize>().is_ok()) =>
                {
                    per_call = arg.strip_prefix("-n").and_then(|n| n.parse().ok())
                }
                _ if arg.starts_with('-') && arg.len() > 1 => {
                    out.err_line(&format!("xargs: unknown option {arg}"));
                    return Ok(2);
                }
                _ => break,
            }
            i += 1;
        }
        let command: Vec<String> = match args.get(i..) {
            Some(rest) if !rest.is_empty() => rest.to_vec(),
            _ => vec!["echo".into()],
        };
        let input = stdin.read_all();
        // No more items than a command line holds; one more shows there
        // were too many, without listing millions of them first.
        let most = (self.limits.max_buffer_bytes / FIELD_COST).saturating_add(1);
        let items: Vec<String> = if let Some(d) = delimiter {
            input
                .split(d)
                .filter(|s| !s.is_empty())
                .take(most)
                .map(|s| s.trim_end_matches('\n').to_string())
                .collect()
        } else if replace.is_some() || by_line {
            input
                .lines()
                .filter(|l| !l.trim().is_empty())
                .take(most)
                .map(str::to_string)
                .collect()
        } else {
            split_quoted(&input, most)
        };
        if items.is_empty() && (skip_empty || replace.is_some()) {
            return Ok(0);
        }
        // Items are arguments: counted like the words of a command line,
        // so that millions of one-letter items are refused, not listed.
        let size = bytes_of(&items).saturating_add(items.len().saturating_mul(FIELD_COST));
        if size > self.limits.max_buffer_bytes {
            return Err(Stop::Fatal(format!(
                "stopped: xargs read more items than fit a command line of {} bytes. Give it less, or use a `while read` loop.",
                self.limits.max_buffer_bytes
            )));
        }
        let per_batch = match (&replace, per_call) {
            (Some(_), _) => 1,
            (None, Some(n)) if n > 0 => n,
            _ => items.len().max(1),
        };
        let mut status = 0;
        self.hold(input.len())?;
        // With no items the command still runs once, as in xargs.
        let none: [String; 0] = [];
        let batches: Vec<&[String]> = if items.is_empty() && !matches!(per_call, Some(n) if n > 0) {
            vec![&none[..]]
        } else {
            items.chunks(per_batch).collect()
        };
        for batch in batches {
            self.loop_tick()?;
            self.tick()?;
            let argv: Vec<String> = match &replace {
                Some(token) => {
                    let item = batch.first().map(String::as_str).unwrap_or_default();
                    // Checked before it is built: every `{}` becomes the item.
                    let size = command.iter().fold(0usize, |size, part| {
                        let hits = part.matches(token.as_str()).count();
                        size.saturating_add(part.len())
                            .saturating_add(hits.saturating_mul(item.len()))
                    });
                    if size > self.limits.max_buffer_bytes {
                        return Err(Stop::Fatal(format!(
                            "stopped: xargs -I would build a command line of more than {} bytes",
                            self.limits.max_buffer_bytes
                        )));
                    }
                    command
                        .iter()
                        .map(|part| part.replace(token.as_str(), item))
                        .collect()
                }
                None => command.iter().chain(batch).cloned().collect(),
            };
            match self.run_argv(&argv, &mut Stdin::empty(), out).await {
                Ok(0) => {}
                Ok(_) => status = 123,
                Err(Stop::Exit(_)) => status = 123,
                Err(stop) => return Err(stop),
            }
            self.check_output(out)?;
        }
        Ok(status)
    }

    /// Evaluates arithmetic: expansions first (`$x`, `$(...)`), then the math.
    async fn arith(
        &mut self,
        expr: &str,
        stdin: &mut Stdin,
        out: &mut Output,
    ) -> Result<i64, Stop> {
        let text = if expr.contains('$') || expr.contains('`') {
            let parts = parse::parse_expansions(expr).map_err(Stop::Fatal)?;
            // `$(( ${a:-$(( ... ))} ))` comes back here: one level deeper.
            self.enter()?;
            let text = self
                .expand_one(&Word(vec![Part::Dq(parts)]), false, stdin, out)
                .await;
            self.leave();
            text?
        } else {
            expr.to_string()
        };
        struct Scope<'s, H: Host>(&'s mut Shell<H>);
        impl<H: Host> arith::Vars for Scope<'_, H> {
            fn get(&self, name: &str) -> Option<String> {
                self.0.get_var(name)
            }
            fn set(&mut self, name: &str, value: String) -> Result<(), String> {
                self.0
                    .set_var(name, value)
                    .map_err(|_| "arithmetic: value too large".to_string())
            }
        }
        match arith::eval(&text, &mut Scope(self)) {
            Ok(value) => Ok(value),
            Err(arith::Error::Limit(message)) => Err(Stop::Fatal(format!("stopped: {message}"))),
            Err(arith::Error::Bad(message)) => {
                out.err_line(&format!("sh: {message}"));
                // The command fails; the script goes on, as in bash.
                self.status = 1;
                Ok(0)
            }
        }
    }

    /// `[[ ... ]]`: its exit status.
    async fn cond(&mut self, words: &[Word], stdin: &mut Stdin, out: &mut Output) -> Exec {
        // Expand each word, keeping operators and patterns apart: the right
        // side of `==` is a pattern, of `=~` a regex.
        let mut tokens: Vec<(String, bool)> = Vec::new();
        for (index, word) in words.iter().enumerate() {
            let operator = word.literal().filter(|w| {
                matches!(
                    *w,
                    "&&" | "||" | "(" | ")" | "!" | "==" | "=" | "!=" | "=~" | "<" | ">"
                ) || (w.starts_with('-') && w.len() <= 3)
            });
            if let Some(op) = operator {
                tokens.push((op.to_string(), true));
                continue;
            }
            let before = index.checked_sub(1).and_then(|i| words[i].literal());
            let as_pattern = matches!(before, Some("==" | "=" | "!="));
            tokens.push((self.expand_one(word, as_pattern, stdin, out).await?, false));
        }
        let mut pos = 0;
        match self.cond_or(&tokens, &mut pos, 0) {
            Ok(value) if pos == tokens.len() => Ok(i32::from(!value)),
            Ok(_) => {
                let found = tokens.get(pos).map(|(t, _)| t.as_str()).unwrap_or_default();
                out.err_line(&format!("sh: [[: unexpected `{}`", shown(found)));
                Ok(2)
            }
            Err(message) => {
                out.err_line(&format!("sh: [[: {message}"));
                Ok(2)
            }
        }
    }

    /// `depth` counts the `!` and `(` this is inside of: they are how the
    /// three functions call each other.
    fn cond_or(
        &self,
        tokens: &[(String, bool)],
        pos: &mut usize,
        depth: usize,
    ) -> Result<bool, String> {
        let mut value = self.cond_and(tokens, pos, depth)?;
        while tokens.get(*pos).is_some_and(|(t, op)| *op && t == "||") {
            *pos = pos.saturating_add(1);
            value = self.cond_and(tokens, pos, depth)? || value;
        }
        Ok(value)
    }

    fn cond_and(
        &self,
        tokens: &[(String, bool)],
        pos: &mut usize,
        depth: usize,
    ) -> Result<bool, String> {
        let mut value = self.cond_primary(tokens, pos, depth)?;
        while tokens.get(*pos).is_some_and(|(t, op)| *op && t == "&&") {
            *pos = pos.saturating_add(1);
            value = self.cond_primary(tokens, pos, depth)? && value;
        }
        Ok(value)
    }

    fn cond_primary(
        &self,
        tokens: &[(String, bool)],
        pos: &mut usize,
        depth: usize,
    ) -> Result<bool, String> {
        if depth > super::MAX_DEPTH {
            return Err(super::too_deep());
        }
        let Some((first, first_is_op)) = tokens.get(*pos) else {
            return Err("an operand is missing".into());
        };
        if *first_is_op && first == "!" {
            *pos = pos.saturating_add(1);
            return Ok(!self.cond_primary(tokens, pos, depth.saturating_add(1))?);
        }
        if *first_is_op && first == "(" {
            *pos = pos.saturating_add(1);
            let value = self.cond_or(tokens, pos, depth.saturating_add(1))?;
            if !tokens.get(*pos).is_some_and(|(t, op)| *op && t == ")") {
                return Err("`(` without `)`".into());
            }
            *pos = pos.saturating_add(1);
            return Ok(value);
        }
        // A unary test: -z x, -f path.
        if *first_is_op && first.starts_with('-') {
            if let Some((operand, false)) = tokens.get(pos.saturating_add(1)) {
                if let Some(value) = text::unary_test(first, operand, &self.files) {
                    *pos = pos.saturating_add(2);
                    return Ok(value);
                }
            }
        }
        if let (Some((op, true)), Some((right, _))) = (
            tokens.get(pos.saturating_add(1)),
            tokens.get(pos.saturating_add(2)),
        ) {
            let result = match op.as_str() {
                "==" | "=" => Some(glob::matches(right, first)),
                "!=" => Some(glob::matches(right, first).map(|matched| !matched)),
                "=~" => Some(
                    pattern::Matcher::new(right, false)
                        .and_then(|matcher| matcher.is_match(first))
                        .map_err(|why| format!("=~ `{}`: {why}", shown(right))),
                ),
                other => text::binary_test(first, other, right),
            };
            if let Some(result) = result {
                *pos = pos.saturating_add(3);
                return result;
            }
        }
        *pos = pos.saturating_add(1);
        Ok(!first.is_empty())
    }

    /// Expands words into arguments: split and globbed where unquoted.
    fn expand_words<'a>(
        &'a mut self,
        words: &'a [Word],
        stdin: &'a mut Stdin,
        out: &'a mut Output,
    ) -> Fut<'a, Result<Vec<String>, Stop>> {
        Box::pin(async move {
            let mut fields = self.fields(false);
            for word in words {
                // `{1..5}` and `{a,b}` in a plain word.
                let expanded = match word.literal() {
                    Some(literal) => brace_expand(literal, self.limits.max_buffer_bytes)
                        .map_err(|e| Stop::Fatal(format!("stopped: {e}")))?,
                    None => None,
                };
                match expanded {
                    Some(list) => {
                        for text in &list {
                            fields.literal(text);
                            fields.end();
                        }
                    }
                    None => {
                        self.expand_into(&word.0, false, &mut fields, stdin, out)
                            .await?;
                        fields.end();
                    }
                }
                self.check_fields(&fields)?;
            }
            let mut argv = Vec::new();
            let mut size = 0usize;
            for field in fields.done {
                if field.glob && glob::has_special(&field.pattern) {
                    // A brace expansion can make thousands of patterns.
                    self.on_time()?;
                    let matches = self.glob_files(&field.pattern);
                    if !matches.is_empty() {
                        // Every match is a file name: counted like the rest.
                        size = size.saturating_add(bytes_of(&matches));
                        if size > self.limits.max_buffer_bytes {
                            fields.overflow = true;
                            break;
                        }
                        argv.extend(matches);
                        continue;
                    }
                }
                size = size.saturating_add(field.text.len());
                argv.push(field.text);
            }
            if fields.overflow {
                return Err(Stop::Fatal(format!(
                    "stopped: a command line expands to more than {} bytes. Pipe the data instead of passing it as arguments.",
                    fields.limit
                )));
            }
            Ok(argv)
        })
    }

    /// Scratch files that match a pattern, as the pattern spelled them
    /// (relative stays relative).
    fn glob_files(&self, pattern: &str) -> Vec<String> {
        let absolute = pattern.starts_with('/');
        let full = if absolute {
            pattern.to_string()
        } else {
            format!("{}/{}", glob::escape(&self.files.cwd), pattern)
        };
        let prefix = format!("{}/", self.files.cwd);
        // `*` does not cross a `/`.
        let depth = full.matches('/').count();
        if !self
            .files
            .paths()
            .any(|path| path.matches('/').count() == depth)
        {
            return Vec::new();
        }
        // Compiled once, not for every file.
        let Ok(Some(matcher)) = glob::whole(&full) else {
            return Vec::new();
        };
        self.files
            .paths()
            .filter(|path| {
                path.matches('/').count() == depth && matcher.is_match(path).unwrap_or(false)
            })
            .map(|path| {
                if absolute {
                    path.clone()
                } else {
                    path.strip_prefix(&prefix).unwrap_or(path).to_string()
                }
            })
            .collect()
    }

    /// Expands a word to one string, without splitting. `as_pattern`: quoted
    /// text is escaped so that only unquoted `*`, `?` and `[` are special.
    fn expand_one<'a>(
        &'a mut self,
        word: &'a Word,
        as_pattern: bool,
        stdin: &'a mut Stdin,
        out: &'a mut Output,
    ) -> Fut<'a, Result<String, Stop>> {
        Box::pin(async move {
            let mut fields = self.fields(true);
            self.expand_into(&word.0, false, &mut fields, stdin, out)
                .await?;
            fields.end();
            self.check_fields(&fields)?;
            Ok(fields
                .done
                .into_iter()
                .map(|f| if as_pattern { f.pattern } else { f.text })
                .collect::<Vec<_>>()
                .join(" "))
        })
    }

    fn expand_into<'a>(
        &'a mut self,
        parts: &'a [Part],
        quoted: bool,
        fields: &'a mut Fields,
        stdin: &'a mut Stdin,
        out: &'a mut Output,
    ) -> Fut<'a, Result<(), Stop>> {
        Box::pin(async move {
            for part in parts {
                match part {
                    Part::Lit(text) => {
                        if quoted {
                            fields.quoted(text);
                        } else {
                            fields.literal(text);
                        }
                    }
                    Part::Quoted(text) => fields.quoted(text),
                    Part::Dq(inner) => {
                        fields.quoted("");
                        self.expand_into(inner, true, fields, stdin, out).await?;
                    }
                    Part::Param(param) => {
                        // "$@": one argument per positional parameter.
                        if param.name == "@"
                            && matches!(param.op, ParamOp::Plain)
                            && !fields.no_split
                        {
                            let positional = self.positional.clone();
                            for (index, value) in positional.iter().enumerate() {
                                if index > 0 {
                                    fields.end();
                                }
                                if quoted {
                                    fields.quoted(value);
                                } else {
                                    fields.split(value, " \t\n");
                                }
                            }
                            continue;
                        }
                        // What is expanded so far waits while the operand
                        // (`${a:-$(...)}`) runs, one level deeper.
                        let mark = self.held;
                        self.hold(fields.bytes)?;
                        self.enter()?;
                        let value = self.param(param, stdin, out).await;
                        self.leave();
                        self.held = mark;
                        self.push_value(&value?, quoted, fields);
                    }
                    Part::Cmd(node) => {
                        let mark = self.held;
                        self.hold(fields.bytes)?;
                        let (mut buffer, _) = self.nested_buffer(out)?;
                        let result = self.exec(node, stdin, &mut buffer).await;
                        self.held = mark;
                        out.err(&buffer.stderr());
                        match result {
                            Ok(status) | Err(Stop::Exit(status)) => self.status = status,
                            Err(stop) => return Err(stop),
                        }
                        self.check_output(&buffer)?;
                        let text = buffer.stdout();
                        self.push_value(text.trim_end_matches('\n'), quoted, fields);
                    }
                    Part::Arith(expr) => {
                        let value = self.arith(expr, stdin, out).await?;
                        self.push_value(&value.to_string(), quoted, fields);
                    }
                    Part::ProcSub(node) => {
                        let mark = self.held;
                        self.hold(fields.bytes)?;
                        let (mut buffer, _) = self.nested_buffer(out)?;
                        let result = self.exec(node, stdin, &mut buffer).await;
                        self.held = mark;
                        out.err(&buffer.stderr());
                        if let Err(stop) = result {
                            if !matches!(stop, Stop::Exit(_)) {
                                return Err(stop);
                            }
                        }
                        self.proc_subs = self.proc_subs.wrapping_add(1);
                        let path = format!("/tmp/.procsub-{}", self.proc_subs % 8);
                        self.files
                            .write(&path, &buffer.stdout(), false)
                            .map_err(|e| Stop::Fatal(format!("<(...): {e}")))?;
                        fields.quoted(&path);
                    }
                }
                self.check_fields(fields)?;
            }
            Ok(())
        })
    }

    fn push_value(&self, value: &str, quoted: bool, fields: &mut Fields) {
        if quoted || fields.no_split {
            if quoted {
                fields.quoted(value);
            } else {
                fields.unquoted(value);
            }
        } else {
            fields.split(value, &self.ifs());
        }
    }

    /// The value of a parameter expansion.
    async fn param(
        &mut self,
        param: &Param,
        stdin: &mut Stdin,
        out: &mut Output,
    ) -> Result<String, Stop> {
        // One word may hold thousands of these, each as long as its value.
        self.on_time()?;
        let current = self.get_var(&param.name);
        Ok(match &param.op {
            ParamOp::Plain => match current {
                Some(value) => value,
                None if self.nounset && !matches!(param.name.as_str(), "@" | "*") => {
                    out.err_line(&format!("sh: {}: unbound variable", param.name));
                    return Err(Stop::Exit(1));
                }
                None => String::new(),
            },
            ParamOp::Length => current.unwrap_or_default().chars().count().to_string(),
            ParamOp::Default { colon, kind, word } => {
                let missing = match &current {
                    None => true,
                    Some(value) => *colon && value.is_empty(),
                };
                match kind {
                    '-' if missing => self.expand_one(word, false, stdin, out).await?,
                    '=' if missing => {
                        let value = self.expand_one(word, false, stdin, out).await?;
                        self.set_var(&param.name, value.clone())?;
                        value
                    }
                    '?' if missing => {
                        let message = self.expand_one(word, false, stdin, out).await?;
                        out.err_line(&format!(
                            "sh: {}: {}",
                            param.name,
                            if message.is_empty() {
                                "parameter not set"
                            } else {
                                &message
                            }
                        ));
                        return Err(Stop::Exit(1));
                    }
                    '+' if !missing => self.expand_one(word, false, stdin, out).await?,
                    '+' => String::new(),
                    _ => current.unwrap_or_default(),
                }
            }
            ParamOp::Trim {
                suffix,
                longest,
                pattern,
            } => {
                let value = current.unwrap_or_default();
                let pattern = self.expand_one(pattern, true, stdin, out).await?;
                if !glob::has_special(&pattern) {
                    let plain = glob::unescape(&pattern);
                    return Ok(if *suffix {
                        value
                            .strip_suffix(plain.as_str())
                            .unwrap_or(&value)
                            .to_string()
                    } else {
                        value
                            .strip_prefix(plain.as_str())
                            .unwrap_or(&value)
                            .to_string()
                    });
                }
                glob::trim(&pattern, &value, *suffix, *longest)
                    .map_err(|why| Stop::Fatal(format!("stopped: ${{{}}}: {why}", param.name)))?
                    .to_string()
            }
            ParamOp::Replace { all, pattern, with } => {
                let value = current.unwrap_or_default();
                let pattern = self.expand_one(pattern, true, stdin, out).await?;
                let with = self.expand_one(with, false, stdin, out).await?;
                if pattern.is_empty() {
                    return Ok(value);
                }
                if !glob::has_special(&pattern) {
                    let plain = glob::unescape(&pattern);
                    // Checked before it is built: every match becomes `with`.
                    let hits = match *all {
                        true => value.matches(plain.as_str()).count(),
                        false => 1,
                    };
                    let size = value.len().saturating_add(hits.saturating_mul(with.len()));
                    if size > self.limits.max_buffer_bytes {
                        return Err(Stop::Fatal(format!(
                            "stopped: ${{{}}} with the replacement would hold more than {} bytes",
                            param.name, self.limits.max_buffer_bytes
                        )));
                    }
                    return Ok(if *all {
                        value.replace(&plain, &with)
                    } else {
                        value.replacen(&plain, &with, 1)
                    });
                }
                glob::replace(
                    &pattern,
                    &value,
                    &with,
                    *all,
                    self.limits.max_buffer_bytes,
                    &self.clock,
                )
                .map_err(|why| Stop::Fatal(format!("stopped: ${{{}}}: {why}", param.name)))?
            }
            ParamOp::Substr { offset, length } => {
                // The offset and the length are the script's numbers, up to
                // the ends of an i64: nothing here may overflow or index
                // outside the value.
                let chars: Vec<char> = current.unwrap_or_default().chars().collect();
                let len = i64::try_from(chars.len()).unwrap_or(i64::MAX);
                let mut start = self.arith(offset, stdin, out).await?;
                if start < 0 {
                    start = len.saturating_add(start).max(0);
                }
                let start = start.min(len);
                let end = match length {
                    Some(length) => {
                        let n = self.arith(length, stdin, out).await?;
                        if n < 0 {
                            len.saturating_add(n).max(start)
                        } else {
                            start.saturating_add(n).min(len)
                        }
                    }
                    None => len,
                };
                let range = usize::try_from(start).unwrap_or(0)..usize::try_from(end).unwrap_or(0);
                chars
                    .get(range)
                    .map(|part| part.iter().collect())
                    .unwrap_or_default()
            }
            ParamOp::Case { upper } => {
                let value = current.unwrap_or_default();
                if *upper {
                    value.to_uppercase()
                } else {
                    value.to_lowercase()
                }
            }
        })
    }
}

/// One argument being built: its text, and the same text as a pattern in
/// which only unquoted characters are special.
#[derive(Default)]
struct Field {
    text: String,
    pattern: String,
    glob: bool,
}

/// What one field costs besides its text, so that empty fields count too.
const FIELD_COST: usize = 32;

#[derive(Default)]
struct Fields {
    done: Vec<Field>,
    current: Option<Field>,
    /// For a word that stays one string: an assignment, a redirect target.
    no_split: bool,
    /// The text of all fields so far, and the most it may become. Text that
    /// does not fit is dropped and `overflow` is set: the caller stops the
    /// script. Nothing is appended first and measured afterwards.
    bytes: usize,
    limit: usize,
    overflow: bool,
}

impl Fields {
    /// Whether `more` bytes still fit; counts them when they do.
    fn room(&mut self, more: usize) -> bool {
        let total = self.bytes.saturating_add(more);
        if total > self.limit {
            self.overflow = true;
            return false;
        }
        self.bytes = total;
        true
    }

    fn field(&mut self) -> &mut Field {
        if self.current.is_none() && !self.room(FIELD_COST) {
            // Over the limit: the field exists so that callers have one,
            // and nothing more is added to it.
        }
        self.current.get_or_insert_with(Field::default)
    }

    /// Quoted text: taken as it is. An empty quoted string still makes an argument.
    fn quoted(&mut self, text: &str) {
        if !self.room(text.len()) {
            return;
        }
        let field = self.field();
        field.text.push_str(text);
        field.pattern.push_str(&glob::escape(text));
    }

    /// Unquoted text from the script.
    fn literal(&mut self, text: &str) {
        if !self.room(text.len()) {
            return;
        }
        let field = self.field();
        field.text.push_str(text);
        field.pattern.push_str(text);
        field.glob = field.glob || glob::has_special(text);
    }

    /// An unquoted expansion that is not split.
    fn unquoted(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.literal(text);
    }

    /// An unquoted expansion: split on the separators in `ifs`.
    fn split(&mut self, text: &str, ifs: &str) {
        let mut piece = String::new();
        for c in text.chars() {
            if !ifs.contains(c) {
                piece.push(c);
                continue;
            }
            if !piece.is_empty() {
                self.literal(&std::mem::take(&mut piece));
            }
            if self.overflow {
                return;
            }
            if c.is_whitespace() {
                self.end();
            } else {
                // A separator that is not blank also makes empty fields.
                self.field();
                self.end();
            }
        }
        if !piece.is_empty() {
            self.literal(&piece);
        }
    }

    fn end(&mut self) {
        if let Some(field) = self.current.take() {
            self.done.push(field);
        }
    }
}

/// The most words one brace expansion makes: `{1..10000}`, or the product
/// of `{a,b}{c,d}...`.
const BRACE_WORDS: usize = 10_000;

/// How many `{` of one word may be plain text before the rest of the word
/// is taken as text too.
const BRACE_PLAIN: usize = 64;

/// One piece of a word with braces: text, or the alternatives of a group.
enum Brace<'a> {
    Text(&'a str),
    Group(Vec<String>),
}

/// The alternatives of `{...}`: `1..5` or `a,b`. `None` when the braces are
/// ordinary text; an error when there would be too many.
fn brace_items(inner: &str) -> Result<Option<Vec<String>>, String> {
    if let Some((from, to)) = inner.split_once("..") {
        let (Ok(a), Ok(b)) = (from.parse::<i64>(), to.parse::<i64>()) else {
            return Ok(None);
        };
        // The ends are the script's numbers: their distance does not fit an
        // i64 when they are far apart.
        let span = a.abs_diff(b);
        if span >= BRACE_WORDS as u64 {
            return Err(format!(
                "the brace range {{{a}..{b}}} makes more than {BRACE_WORDS} words"
            ));
        }
        let numbers: Vec<String> = if a <= b {
            (a..=b).map(|n| n.to_string()).collect()
        } else {
            (b..=a).rev().map(|n| n.to_string()).collect()
        };
        return Ok(Some(numbers));
    }
    if !inner.contains(',') {
        return Ok(None);
    }
    let items: Vec<String> = inner
        .split(',')
        .take(BRACE_WORDS.saturating_add(1))
        .map(str::to_string)
        .collect();
    if items.len() > BRACE_WORDS {
        return Err(format!("a brace list makes more than {BRACE_WORDS} words"));
    }
    Ok(Some(items))
}

/// `{1..5}` and `{a,b}` in a literal word, as bash orders them
/// (`{a,b}{1,2}` is `a1 a2 b1 b2`). `None` when there is nothing to expand.
///
/// The number of words and their bytes together are worked out before any
/// word is built, and refused past [`BRACE_WORDS`] and `max_bytes`: a range
/// next to a long word, or a row of groups, multiplies.
fn brace_expand(word: &str, max_bytes: usize) -> Result<Option<Vec<String>>, String> {
    let mut pieces: Vec<Brace> = Vec::new();
    let mut rest = word;
    let mut text_start = 0usize;
    let mut scan = 0usize;
    // Every `{` that turns out to be text is read up to its `}`: a word of
    // nothing but `{` would be read as often as it is long.
    let mut plain = 0usize;
    while let Some(open) = rest.get(scan..).and_then(|r| r.find('{')) {
        if plain > BRACE_PLAIN {
            break;
        }
        let open = scan.saturating_add(open);
        let after_open = open.saturating_add(1);
        let Some(close) = rest.get(after_open..).and_then(|r| r.find('}')) else {
            break;
        };
        let close = after_open.saturating_add(close);
        let inner = rest.get(after_open..close).unwrap_or_default();
        match brace_items(inner)? {
            Some(items) => {
                let before = rest.get(text_start..open).unwrap_or_default();
                if !before.is_empty() {
                    pieces.push(Brace::Text(before));
                }
                pieces.push(Brace::Group(items));
                rest = rest.get(close.saturating_add(1)..).unwrap_or_default();
                text_start = 0;
                scan = 0;
            }
            // Not a group: the `{` is text, the search goes on behind it.
            None => {
                scan = after_open;
                plain = plain.saturating_add(1);
            }
        }
    }
    if !pieces.iter().any(|piece| matches!(piece, Brace::Group(_))) {
        return Ok(None);
    }
    let tail = rest.get(text_start..).unwrap_or_default();
    if !tail.is_empty() {
        pieces.push(Brace::Text(tail));
    }

    // How many words, and how many bytes in all of them.
    let mut words = 1usize;
    for piece in &pieces {
        if let Brace::Group(items) = piece {
            words = words.saturating_mul(items.len());
            if words > BRACE_WORDS {
                return Err(format!(
                    "a brace expansion makes more than {BRACE_WORDS} words"
                ));
            }
        }
    }
    let mut bytes = 0usize;
    for piece in &pieces {
        let share = match piece {
            // Text is in every word.
            Brace::Text(text) => words.saturating_mul(text.len()),
            // Each alternative is in `words / alternatives` words.
            Brace::Group(items) => {
                let each = words.checked_div(items.len()).unwrap_or(0);
                each.saturating_mul(bytes_of(items))
            }
        };
        bytes = bytes.saturating_add(share);
    }
    if bytes > max_bytes {
        return Err(format!(
            "a brace expansion makes {words} words of more than {max_bytes} bytes together"
        ));
    }

    let mut out: Vec<String> = vec![String::new()];
    for piece in &pieces {
        match piece {
            Brace::Text(text) => out.iter_mut().for_each(|word| word.push_str(text)),
            Brace::Group(items) => {
                let mut next = Vec::with_capacity(out.len().saturating_mul(items.len()));
                for word in &out {
                    for item in items {
                        next.push(format!("{word}{item}"));
                    }
                }
                out = next;
            }
        }
    }
    Ok(Some(out))
}

/// The bytes a list of strings holds.
fn bytes_of(items: &[String]) -> usize {
    items
        .iter()
        .fold(0usize, |sum, item| sum.saturating_add(item.len()))
}

/// The start of a piece of the script, for an error message.
fn shown(text: &str) -> String {
    let mut short: String = text.chars().take(40).collect();
    if short.len() < text.len() {
        short.push_str("...");
    }
    short
}

/// Whitespace-separated items, with quotes and backslashes as xargs reads
/// them. No more than `most`: the caller refuses that many.
fn split_quoted(text: &str, most: usize) -> Vec<String> {
    let mut items = Vec::new();
    let mut current = String::new();
    let mut has = false;
    let mut quote: Option<char> = None;
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => current.push(c),
            (None, '\'' | '"') => {
                quote = Some(c);
                has = true;
            }
            (None, '\\') => {
                if let Some(next) = chars.next() {
                    current.push(next);
                    has = true;
                }
            }
            (None, _) if c.is_whitespace() => {
                if has || !current.is_empty() {
                    items.push(std::mem::take(&mut current));
                    has = false;
                    if items.len() >= most {
                        return items;
                    }
                }
            }
            (None, _) => current.push(c),
        }
    }
    if has || !current.is_empty() {
        items.push(current);
    }
    items
}
