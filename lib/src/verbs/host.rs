//! The verbs as the data commands of the agent shell.

use std::cell::RefCell;

use super::{help, run, Backend, Cx, Io, HELP, VERBS};
use crate::{
    errors::AtomicResult,
    shell::{Clock, Host, Output, Stdin},
};

/// What a model is told about a tool that runs a script: `data` is what the
/// script works on, `rights` what it may change and `variables` what
/// `$DRIVES` and `$AGENT` hold. `every_verb`: also the commands that delete,
/// share and call apps, for a host that offers them.
pub fn tool_description(data: &str, rights: &str, variables: &str, every_verb: bool) -> String {
    let commands: Vec<&str> = HELP
        .lines()
        .filter(|line| {
            every_verb
                || !["destroy", "share", "call"]
                    .iter()
                    .any(|verb| line.trim_start().starts_with(verb))
        })
        .collect();
    format!(
        "Runs a bash script against {data} and returns what it printed, with the exit code when it is not 0. {rights}\n\
         Bash grammar with built-in commands only: no file system, no network, no other programs. \
         Data commands print one JSON object per line, keyed by property shortname, with the subject as @id; pipe them into jq. \
         Prefer one script that reads, filters and counts over many separate tool calls.\n\
         {}\n\
         Text: jq grep sed head tail wc sort uniq cut tr echo printf cat test xargs date base64 tee. \
         Shell: pipes, ; && ||, variables, $(...), $((...)), for, while read, if, case, functions, > >> < <<EOF. \
         Files written with > are kept in a scratch space between calls; one script runs at a time. COMMAND --help has the options; help lists everything.\n\
         $DRIVE is the drive commands work in unless you pass --drive or a subject, {variables} \
         Example: query --class document --limit 5 | jq -r '.name'",
        commands.join("\n")
    )
}

/// Gives a [`crate::shell::Shell`] the data verbs of a [`Backend`].
pub struct ShellHost<B: Backend> {
    pub backend: B,
}

struct Streams<'a> {
    stdin: RefCell<&'a mut Stdin>,
    out: RefCell<&'a mut Output>,
    clock: &'a Clock,
}

/// The most rows one data command gives a script. A row costs about a
/// millisecond to read and key, and the store answers a query in one piece,
/// which the deadline cannot interrupt.
const MOST_ROWS: usize = 2_000;

impl Io for Streams<'_> {
    fn line(&self, text: &str) {
        self.out.borrow_mut().line(text);
    }

    fn note(&self, text: &str) {
        self.out.borrow_mut().err_line(text);
    }

    fn stdin(&self) -> AtomicResult<String> {
        Ok(self.stdin.borrow_mut().read_all())
    }

    fn stop(&self) -> Option<String> {
        if self.clock.late_now() {
            return Some("stopped: the script's time is up".into());
        }
        let out = self.out.borrow();
        out.overflowed().then(|| {
            format!(
                "stopped: the output is larger than {} bytes. Ask for less with --limit or --where.",
                out.limit()
            )
        })
    }

    fn most_rows(&self) -> usize {
        MOST_ROWS
    }
}

#[async_trait::async_trait(?Send)]
impl<B: Backend> Host for ShellHost<B> {
    fn has(&self, name: &str) -> bool {
        VERBS.contains(&name) && !self.backend.without().contains(&name)
    }

    async fn run(
        &self,
        name: &str,
        args: &[String],
        stdin: &mut Stdin,
        out: &mut Output,
        clock: &Clock,
    ) -> i32 {
        if args.iter().any(|arg| arg == "--help" || arg == "-h") {
            out.line(help(name).unwrap_or(HELP));
            return 0;
        }
        let streams = Streams {
            stdin: RefCell::new(stdin),
            out: RefCell::new(out),
            clock,
        };
        let cx = Cx {
            b: &self.backend,
            io: &streams,
        };
        match run(cx, name, args).await {
            Ok(()) => 0,
            Err(error) => {
                streams.note(&format!("{name}: {error}"));
                1
            }
        }
    }

    fn overview(&self) -> String {
        let without = self.backend.without();
        HELP.lines()
            .filter(|line| {
                let verb = line.split_whitespace().next().unwrap_or_default();
                !without.contains(&verb)
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}
