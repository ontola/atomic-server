//! The verbs as the data commands of the agent shell.

use std::cell::RefCell;

use super::{help, run, Backend, Cx, Io, HELP, VERBS};
use crate::{
    errors::AtomicResult,
    shell::{Clock, Host, Output, Stdin},
};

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
const MOST_ROWS: usize = 5_000;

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
        VERBS.contains(&name)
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
        HELP.to_string()
    }
}
