//! The verbs as the data commands of the agent shell.

use std::cell::RefCell;

use super::{help, run, Backend, Cx, Io, HELP, VERBS};
use crate::{
    errors::AtomicResult,
    shell::{Host, Output, Stdin},
};

/// Gives a [`crate::shell::Shell`] the data verbs of a [`Backend`].
pub struct ShellHost<B: Backend> {
    pub backend: B,
}

struct Streams<'a> {
    stdin: RefCell<&'a mut Stdin>,
    out: RefCell<&'a mut Output>,
}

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
}

#[async_trait::async_trait(?Send)]
impl<B: Backend> Host for ShellHost<B> {
    fn has(&self, name: &str) -> bool {
        VERBS.contains(&name)
    }

    async fn run(&self, name: &str, args: &[String], stdin: &mut Stdin, out: &mut Output) -> i32 {
        if args.iter().any(|arg| arg == "--help" || arg == "-h") {
            out.line(help(name).unwrap_or(HELP));
            return 0;
        }
        let streams = Streams {
            stdin: RefCell::new(stdin),
            out: RefCell::new(out),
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
