//! The interpreter end to end: scripts in, output and exit code out.

use super::*;

fn block_on<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime")
        .block_on(future)
}

fn run(script: &str) -> ShellResult {
    run_with(script, Limits::default())
}

fn run_with(script: &str, limits: Limits) -> ShellResult {
    block_on(Shell::new(NoHost, limits).run(script))
}

/// Stdout of a script that must succeed.
fn sh(script: &str) -> String {
    let result = run(script);
    assert_eq!(result.exit_code, 0, "`{script}` failed: {}", result.stderr);
    result.stdout
}

/// A host with two verbs, to see what reaches it.
struct Echo;

#[async_trait::async_trait(?Send)]
impl Host for Echo {
    fn has(&self, name: &str) -> bool {
        matches!(name, "ls" | "cat" | "query" | "set")
    }

    async fn run(
        &self,
        name: &str,
        args: &[String],
        stdin: &mut Stdin,
        out: &mut Output,
        _: &crate::shell::Clock,
    ) -> i32 {
        if name == "set" {
            out.err_line("set: you may not write here");
            return 1;
        }
        let piped = stdin.read_all();
        out.line(&format!(
            "{{\"verb\":\"{name}\",\"args\":\"{}\",\"stdin\":{}}}",
            args.join(" "),
            piped.len()
        ));
        0
    }

    fn overview(&self) -> String {
        "query --class CLASS   find resources".into()
    }
}

fn host(script: &str) -> ShellResult {
    block_on(Shell::new(Echo, Limits::default()).run(script))
}

#[test]
fn words_quotes_and_variables() {
    assert_eq!(sh("echo hello   world"), "hello world\n");
    assert_eq!(sh("echo 'a  b' \"c  d\""), "a  b c  d\n");
    assert_eq!(sh("x=1; y=\"$x 2\"; echo $y \"$y\" '$y'"), "1 2 1 2 $y\n");
    assert_eq!(sh("x='a b'; for w in $x; do echo $w; done"), "a\nb\n");
    assert_eq!(sh("x='a b'; for w in \"$x\"; do echo $w; done"), "a b\n");
    assert_eq!(sh("echo ${missing:-fallback} ${#missing}"), "fallback 0\n");
    assert_eq!(
        sh("f=report.final.json; echo ${f%.json} ${f%%.*} ${f#*.} ${f##*.}"),
        "report.final report final.json json\n"
    );
    assert_eq!(
        sh("s=hello; echo ${s:1:3} ${s/l/L} ${s//l/L} ${s^^}"),
        "ell heLlo heLLo HELLO\n"
    );
    assert_eq!(sh("echo $((2 + 3 * 4)) $(( (2 + 3) * 4 ))"), "14 20\n");
    assert_eq!(sh("i=0; i=$((i + 1)); ((i++)); echo $i"), "2\n");
    assert_eq!(sh("echo a{1,2}b {1..3}"), "a1b a2b 1 2 3\n");
    assert_eq!(sh("echo $'a\\tb'"), "a\tb\n");
    assert_eq!(sh("x=5; echo \"cost: \\$$x\""), "cost: $5\n");
    assert_eq!(sh("echo \"$(echo one; echo two)\""), "one\ntwo\n");
    assert_eq!(sh("echo `echo back`"), "back\n");
    assert_eq!(sh("x=a; x+=b; echo $x"), "ab\n");
}

#[test]
fn pipes_lists_and_status() {
    assert_eq!(
        sh("printf 'b\\na\\nb\\n' | sort | uniq -c | sort -rn | head -1"),
        "      2 b\n"
    );
    assert_eq!(sh("true && echo yes || echo no"), "yes\n");
    assert_eq!(sh("false && echo yes || echo no"), "no\n");
    assert_eq!(sh("false; echo $?"), "1\n");
    assert_eq!(sh("! false; echo $?"), "0\n");
    assert_eq!(run("exit 3").exit_code, 3);
    assert_eq!(run("false").exit_code, 1);
    assert_eq!(run("false | true").exit_code, 0);
    assert_eq!(run("set -o pipefail; false | true").exit_code, 1);
    let result = run("set -e; echo before; false; echo after");
    assert_eq!((result.stdout.as_str(), result.exit_code), ("before\n", 1));
    assert_eq!(
        sh("set -e; if false; then echo no; fi; false || echo ok"),
        "ok\n"
    );
    assert_eq!(
        sh("echo '{\"a\":[1,2]}' | jq -c '.a | map(. * 2)'"),
        "[2,4]\n"
    );
    assert_eq!(sh("printf '%s\\n' 1 2 3 | wc -l | tr -d ' '"), "3\n");
}

#[test]
fn control_flow() {
    assert_eq!(sh("for i in 1 2 3; do echo -n $i; done; echo"), "123\n");
    assert_eq!(
        sh("for ((i = 0; i < 3; i++)); do echo $i; done"),
        "0\n1\n2\n"
    );
    assert_eq!(
        sh("i=0; while [ $i -lt 3 ]; do i=$((i + 1)); done; echo $i"),
        "3\n"
    );
    assert_eq!(
        sh("i=0; until [ $i -ge 2 ]; do i=$((i + 1)); done; echo $i"),
        "2\n"
    );
    assert_eq!(
        sh("for i in 1 2 3 4; do [ $i = 2 ] && continue; [ $i = 4 ] && break; echo $i; done"),
        "1\n3\n"
    );
    assert_eq!(
        sh("if [ a = b ]; then echo 1; elif [ a = a ]; then echo 2; else echo 3; fi"),
        "2\n"
    );
    assert_eq!(sh("x=task.json; case $x in *.csv) echo csv;; *.json|*.ndjson) echo json;; *) echo other;; esac"), "json\n");
    assert_eq!(
        sh("if [[ abc == a* && 3 -gt 2 ]]; then echo yes; fi"),
        "yes\n"
    );
    assert_eq!(
        sh("if [[ abc123 =~ ^[a-z]+([0-9]+)$ ]]; then echo match; fi"),
        "match\n"
    );
    assert_eq!(
        sh("[ -z \"\" ] && [ -n x ] && [ 1 -eq 1 ] && echo ok"),
        "ok\n"
    );
    assert_eq!(
        sh("printf 'a 1\\nb 2\\n' | while read name n; do echo \"$n:$name\"; done"),
        "1:a\n2:b\n"
    );
    assert_eq!(
        sh("printf 'a,1\\nb,2\\n' | while IFS=, read -r name n; do echo \"$n $name\"; done"),
        "1 a\n2 b\n"
    );
    assert_eq!(
        sh("n=0; while read line; do n=$((n + 1)); done < <(printf '%s\\n' 1 2 3 4); echo $n"),
        "4\n"
    );
    // `jq -n` in the body must not take the lines the loop still has to read.
    assert_eq!(
        sh("printf 'a,1\\nb,2\\n' | while IFS=, read -r name n; do jq -nc --arg name \"$name\" --argjson n \"$n\" '{name:$name,n:$n}'; done"),
        "{\"name\":\"a\",\"n\":1}\n{\"name\":\"b\",\"n\":2}\n"
    );
    assert_eq!(sh("echo 1 2 3 | xargs echo"), "1 2 3\n");
    assert_eq!(
        sh("printf '%s\\n' 1 2 | xargs -I{} echo item {}"),
        "item 1\nitem 2\n"
    );
    assert_eq!(
        sh("printf 'x\\ny\\n' | xargs -n1 echo got"),
        "got x\ngot y\n"
    );
}

#[test]
fn functions() {
    assert_eq!(
        sh("greet() { echo \"hi $1\"; }; greet you; greet me"),
        "hi you\nhi me\n"
    );
    assert_eq!(sh("function count { echo $#; }; count a b c"), "3\n");
    assert_eq!(sh("f() { return 4; }; f; echo $?"), "4\n");
    assert_eq!(
        sh("f() { local x=inner; echo $x; }; x=outer; f; echo $x"),
        "inner\nouter\n"
    );
    assert_eq!(
        sh("all() { for a in \"$@\"; do echo \"[$a]\"; done; }; all 'a b' c"),
        "[a b]\n[c]\n"
    );
}

#[test]
fn redirects_and_scratch_files() {
    assert_eq!(
        sh("echo one > /tmp/a.txt; echo two >> /tmp/a.txt; cat /tmp/a.txt"),
        "one\ntwo\n"
    );
    assert_eq!(sh("echo x > a; cat < a; wc -l < a | tr -d ' '"), "x\n1\n");
    assert_eq!(sh("echo oops >&2 2>/dev/null; echo fine"), "fine\n");
    assert_eq!(sh("nosuchcommand 2>/dev/null; echo $?"), "127\n");
    assert_eq!(
        sh("nosuchcommand > /tmp/out 2>&1; grep -c 'not found' /tmp/out"),
        "1\n"
    );
    assert_eq!(sh("cat <<EOF\nvalue: $((1 + 1))\nEOF"), "value: 2\n");
    assert_eq!(
        sh("cat <<'EOF'\nvalue: $((1 + 1))\nEOF"),
        "value: $((1 + 1))\n"
    );
    assert_eq!(sh("tr a-z A-Z <<< hello"), "HELLO\n");
    assert_eq!(
        sh("echo '{\"a\":1}' > /tmp/x.json; jq .a /tmp/x.json"),
        "1\n"
    );
    assert_eq!(sh("echo hi | tee /tmp/t > /dev/null; cat /tmp/t"), "hi\n");
    assert_eq!(
        sh("mkdir -p /tmp/d; echo 1 > /tmp/d/a; echo 2 > /tmp/d/b; cat /tmp/d/*"),
        "1\n2\n"
    );
    assert_eq!(
        sh("echo 1 > /tmp/a; rm /tmp/a; [ -f /tmp/a ] || echo gone"),
        "gone\n"
    );
    assert_eq!(
        sh("{ echo a; echo b; } > /tmp/g; wc -l < /tmp/g | tr -d ' '"),
        "2\n"
    );
    assert_eq!(
        sh("echo a > f1; echo b > f2; diff_ok=$(cat f1 f2 | wc -l | tr -d ' '); echo $diff_ok"),
        "2\n"
    );
}

#[test]
fn files_survive_between_runs_but_variables_do_not() {
    let mut shell = Shell::new(NoHost, Limits::default());
    block_on(shell.run("x=kept; echo saved > /tmp/keep"));
    let second = block_on(shell.run("echo \"[$x]\"; cat /tmp/keep"));
    assert_eq!(second.stdout, "[]\nsaved\n");
}

#[test]
fn stderr_and_output_order() {
    let result = run("echo out; echo err >&2; echo out2");
    assert_eq!(result.stdout, "out\nout2\n");
    assert_eq!(result.stderr, "err\n");
    assert_eq!(result.output, "out\nerr\nout2\n");
    let result = run("nosuchcommand arg");
    assert_eq!(result.exit_code, 127);
    assert!(
        result.stderr.contains("nosuchcommand: command not found"),
        "{}",
        result.stderr
    );
    let result = run("awk '{print $1}'");
    assert!(result.stderr.contains("jq"), "{}", result.stderr);
}

#[test]
fn syntax_errors_stop_before_anything_runs() {
    for script in [
        "echo a; if true; then echo b",
        "echo 'open",
        "echo a | | b",
        "for x in; do",
        "echo $(echo",
    ] {
        let result = run(script);
        assert_eq!(result.exit_code, 2, "{script}");
        assert!(
            result.stdout.is_empty(),
            "{script} printed {}",
            result.stdout
        );
        assert!(
            result.stderr.starts_with("sh: "),
            "{script}: {}",
            result.stderr
        );
    }
    let result = run("sleep 100 &");
    assert_eq!(result.exit_code, 2);
    assert!(result.stderr.contains("background"), "{}", result.stderr);
}

#[test]
fn help_lists_commands() {
    let help = sh("help");
    for name in ["jq", "grep", "sed", "xargs", "sort"] {
        assert!(help.contains(name), "help misses {name}");
    }
    assert!(sh("grep --help").contains("grep"));
    assert!(sh("jq --help").contains("FILTER"));
    let result = host("help");
    assert!(
        result.stdout.contains("query --class CLASS"),
        "{}",
        result.stdout
    );
}

#[test]
fn host_verbs_get_arguments_and_stdin() {
    assert_eq!(
        host("query --class task --where 'status=open'").stdout,
        "{\"verb\":\"query\",\"args\":\"--class task --where status=open\",\"stdin\":0}\n"
    );
    assert_eq!(
        host("atomic-cli query --class task").stdout,
        "{\"verb\":\"query\",\"args\":\"--class task\",\"stdin\":0}\n"
    );
    assert_eq!(
        host("echo abc | query -").stdout,
        "{\"verb\":\"query\",\"args\":\"-\",\"stdin\":4}\n"
    );
    assert_eq!(host("query x | jq -r .verb").stdout, "query\n");
    // `ls` and `cat` go to the store for subjects, to the scratch files otherwise.
    assert_eq!(
        host("ls").stdout,
        "{\"verb\":\"ls\",\"args\":\"\",\"stdin\":0}\n"
    );
    assert_eq!(
        host("cat did:ad:abc").stdout,
        "{\"verb\":\"cat\",\"args\":\"did:ad:abc\",\"stdin\":0}\n"
    );
    assert_eq!(
        host("cat --text did:ad:abc").stdout,
        "{\"verb\":\"cat\",\"args\":\"--text did:ad:abc\",\"stdin\":0}\n"
    );
    assert_eq!(host("echo local > /tmp/f; cat /tmp/f").stdout, "local\n");
    assert_eq!(host("echo piped | cat").stdout, "piped\n");
    let refused = host("set did:ad:abc name=x; echo status=$?");
    assert!(refused.stderr.contains("may not write"));
    assert_eq!(refused.stdout, "status=1\n");
    // An option's value is not a file name.
    assert_eq!(host("ls --limit 5 | jq -r .verb").stdout, "ls\n");
    assert_eq!(
        host("ls --as json --limit 5 | jq -r .args").stdout,
        "--as json --limit 5\n"
    );
    assert_eq!(host("echo x > /tmp/f; ls -1 /tmp").stdout, "f\n");
}

// ---- Limits and isolation ----

#[test]
fn an_endless_loop_stops_at_the_loop_budget() {
    let result = run("while true; do :; done; echo never");
    assert_eq!(result.exit_code, 124);
    assert!(result.stderr.contains("loop"), "{}", result.stderr);
    assert!(!result.stdout.contains("never"));
    let result = run("for ((;;)); do :; done");
    assert_eq!(result.exit_code, 124);
    let result = run("f() { f; }; f");
    assert_eq!(result.exit_code, 124);
    assert!(result.stderr.contains("deep"), "{}", result.stderr);
}

#[test]
fn a_long_script_stops_at_the_step_budget() {
    let limits = Limits {
        max_steps: 50,
        ..Limits::default()
    };
    let script = "echo x\n".repeat(100);
    let result = run_with(&script, limits);
    assert_eq!(result.exit_code, 124);
    assert!(result.stderr.contains("commands"), "{}", result.stderr);
    assert!(result.stdout.lines().count() <= 50);
}

#[test]
fn a_slow_script_stops_at_the_deadline() {
    let limits = Limits {
        max_millis: 0,
        ..Limits::default()
    };
    let mut shell = Shell::new(NoHost, limits);
    // The clock jumps a second at every reading.
    fn clock() -> i64 {
        use std::sync::atomic::{AtomicI64, Ordering};
        static NOW: AtomicI64 = AtomicI64::new(0);
        NOW.fetch_add(1000, Ordering::SeqCst)
    }
    shell.set_clock(clock);
    let result = block_on(shell.run("echo a; echo b; echo c"));
    assert_eq!(result.exit_code, 124);
    assert!(result.stderr.contains("ran longer"), "{}", result.stderr);
    // `sleep` does not wait: it is counted against the budget instead.
    let started = std::time::Instant::now();
    run("sleep 30");
    assert!(started.elapsed().as_secs() < 5);
}

#[test]
fn output_is_cut_with_a_notice() {
    let limits = Limits {
        max_output_bytes: 200,
        ..Limits::default()
    };
    let result = run_with("printf '%s\\n' {1..2000}", limits);
    assert!(result.truncated);
    assert!(result.output.len() < 500, "{}", result.output.len());
    assert!(result.output.contains("truncated"), "{}", result.output);
    assert_eq!(result.exit_code, 0);
}

#[test]
fn memory_is_bounded() {
    // A variable doubled until it would pass the buffer limit.
    let result = run("x=aaaaaaaaaaaaaaaa; while true; do x=$x$x; done");
    assert_eq!(result.exit_code, 124);
    // Output piled up in a pipe.
    let limits = Limits {
        max_buffer_bytes: 10_000,
        ..Limits::default()
    };
    let result = run_with(
        "i=0; while [ $i -lt 1000 ]; do echo 0123456789abcdef; i=$((i + 1)); done | wc -l",
        limits,
    );
    assert_ne!(result.exit_code, 0);
    assert!(
        result.stderr.contains("wrote more than 10000 bytes"),
        "{}",
        result.stderr
    );
    // Files: a cap on bytes and on how many.
    let limits = Limits {
        max_files_bytes: 1000,
        max_files: 3,
        ..Limits::default()
    };
    let result = run_with("printf '%s\\n' {1..1000} > /tmp/big", limits.clone());
    assert_ne!(result.exit_code, 0);
    let result = run_with(
        "for i in 1 2 3 4 5; do echo $i > /tmp/f$i || exit 9; done",
        limits,
    );
    assert_eq!(result.exit_code, 9);
    // A script over the size limit is refused whole.
    let limits = Limits {
        max_script_bytes: 100,
        ..Limits::default()
    };
    assert_eq!(run_with(&"echo a;".repeat(100), limits).exit_code, 2);
}

#[test]
fn nothing_outside_is_readable() {
    std::env::set_var("ATOMIC_SHELL_PROBE", "leaks");
    for script in [
        "echo \"[$ATOMIC_SHELL_PROBE][$HOME][$PATH][$USER]\"",
        "env",
        "printenv",
        "printenv ATOMIC_SHELL_PROBE",
        "export -p",
        "set",
        "declare -p",
        "jq -n 'env, $ENV'",
        "echo ${!ATOMIC*}",
        "eval 'echo $ATOMIC_SHELL_PROBE'",
        "sh -c 'echo $ATOMIC_SHELL_PROBE'",
    ] {
        let result = run(script);
        assert!(
            !result.output.contains("leaks"),
            "`{script}` leaked: {}",
            result.output
        );
        assert!(
            !result.output.contains("/root") && !result.output.contains("/usr"),
            "`{script}`: {}",
            result.output
        );
    }
    for script in [
        "cat /etc/passwd",
        "cat /etc/hostname",
        "cat < /etc/passwd",
        "cat /proc/self/environ",
        "head -1 /etc/passwd",
        "grep root /etc/passwd",
        "jq . /etc/passwd",
        "jq -n --rawfile f /etc/passwd '$f'",
        "source /etc/profile",
        ". /etc/passwd",
        "wc -l ../../../etc/passwd",
        "sed -n 1p /etc/passwd",
        "echo $(< /etc/passwd)",
        "ls /etc",
        "ls /",
        "cat /dev/urandom",
        "cat /dev/zero",
    ] {
        let result = run(script);
        assert!(
            !result.output.contains("root:"),
            "`{script}` read a real file: {}",
            result.output
        );
        assert!(
            !result.stdout.contains("passwd"),
            "`{script}` saw a real directory: {}",
            result.stdout
        );
    }
    // Writing goes to the scratch space, never to disk.
    let probe = std::env::temp_dir().join("atomic-shell-probe-file");
    let _ = std::fs::remove_file(&probe);
    let result = run(&format!(
        "echo x > {}; cat {}",
        probe.display(),
        probe.display()
    ));
    assert_eq!(result.stdout, "x\n");
    assert!(!probe.exists());
    // No processes and no network.
    for script in [
        "curl https://example.com",
        "wget x",
        "bash -c 'curl x'",
        "python3 -c 'print(1)'",
        "/bin/ls",
        "exec /bin/sh",
        "ssh host",
        "nc -l 1",
    ] {
        let result = run(script);
        assert_ne!(result.exit_code, 0, "`{script}` ran");
    }
}

#[test]
fn a_caller_can_give_variables() {
    let mut shell = Shell::new(NoHost, Limits::default()).with_variable("DRIVE", "did:ad:x");
    assert_eq!(
        block_on(shell.run("echo $DRIVE; DRIVE=y")).stdout,
        "did:ad:x\n"
    );
    // Every run starts with it again.
    assert_eq!(block_on(shell.run("echo $DRIVE")).stdout, "did:ad:x\n");
}

#[test]
fn a_syntax_error_says_where_it_is() {
    // A script may run to the tool's 64 KiB and an agent writes it in one
    // go; an error that names only the construct leaves the script to be
    // bisected by hand. The ones for unclosed text say the line and column.
    let result = run("echo one\necho \"two\n");
    assert_eq!(result.exit_code, 2);
    assert!(
        result
            .stderr
            .contains("a double quote (\") is not closed (line 2, column 6)"),
        "{}",
        result.stderr
    );
    let result = run("echo one\necho two\necho 'three\n");
    assert!(
        result
            .stderr
            .contains("a single quote (') is not closed (line 3, column 6)"),
        "{}",
        result.stderr
    );
    let result = run("echo `date\n");
    assert!(
        result
            .stderr
            .contains("a backtick (`) is not closed (line 1, column 6)"),
        "{}",
        result.stderr
    );
    let result = run("echo $'abc\n");
    assert!(
        result
            .stderr
            .contains("$'...' is not closed (line 1, column 6)"),
        "{}",
        result.stderr
    );
}

#[test]
fn an_unclosed_here_document_says_where() {
    let result = run("echo one\ncat <<EOF\ntwo\n");
    assert_eq!(result.exit_code, 2);
    assert!(
        result.stderr.contains("here-document `EOF` is not closed"),
        "{}",
        result.stderr
    );
    assert!(
        result.stderr.contains("(line 2, column 7)"),
        "{}",
        result.stderr
    );
}

#[test]
fn a_position_counts_the_here_documents_before_it() {
    let says = |script: &str, position: &str| {
        let result = run(script);
        assert_eq!(result.exit_code, 2, "{script}");
        assert!(
            result.stderr.contains(position),
            "{script}: {}",
            result.stderr
        );
    };
    says("cat <<EOF\na\nEOF\necho \"x", "(line 4, column 6)");
    says(
        "cat <<EOF\na\nb\nc\nEOF\necho one\necho two\n)",
        "(line 8, column 1)",
    );
    // Two on one line, and text within a here-document.
    says("cat <<A <<B\na\nA\nb\nB\necho 'x", "(line 6, column 6)");
    says("cat <<A <<B\na\nA\n$(echo \"x)\nB\n", "(line 4, column 8)");
    says("cat <<EOF\na\nEOF\necho ${x", "(line 4, column 6)");
}

#[test]
fn text_with_other_lines_or_columns_names_no_position() {
    for script in ["echo\necho `echo 'x`", "cat <<-EOF\n\t$(echo 'x)\n\tEOF\n"] {
        let result = run(script);
        assert_eq!(result.exit_code, 2, "{script}");
        assert!(
            result.stderr.contains("is not closed") && !result.stderr.contains("(line"),
            "{script}: {}",
            result.stderr
        );
    }
}

#[test]
fn an_unexpected_token_says_where() {
    let result = run("echo one\n)\n");
    assert_eq!(result.exit_code, 2);
    assert!(
        result.stderr.contains("(line 2, column 1)"),
        "{}",
        result.stderr
    );
}

#[test]
fn an_escaped_closing_quote_swallows_up_to_the_next_one() {
    // Bash semantics, pinned: \" inside "..." is a literal quote; the string
    // runs on to the next quote and the lines in between are its content,
    // not commands. Text with a trailing backslash, embedded in a script,
    // therefore parses but does less than it looks like.
    assert_eq!(sh("echo \"a \\\"\nb\"\n"), "a \"\nb\n");
}
