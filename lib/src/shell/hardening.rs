//! Scripts written to break the shell: each must end with an error and an
//! exit code, never with a panic, a stack overflow, an allocation the limits
//! do not allow, or a step that outlives the deadline. See the security
//! review of PR 2812 and `planning/agent-shell.md`.

use super::*;

fn run(script: &str) -> ShellResult {
    run_with(script, Limits::default())
}

fn run_with(script: &str, limits: Limits) -> ShellResult {
    on_stack(|| block_on(script, limits)).expect("the script must not panic")
}

fn block_on(script: &str, limits: Limits) -> ShellResult {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime")
        .block_on(async move { Shell::new(NoHost, limits).run(script).await })
}

/// Runs a script on a thread with `stack` bytes of stack.
fn run_on(stack: usize, script: &str) -> ShellResult {
    let script = script.to_string();
    std::thread::Builder::new()
        .stack_size(stack)
        .spawn(move || block_on(&script, Limits::default()))
        .expect("thread")
        .join()
        .expect("the script must not panic")
}

/// Fails with what the script said when it did not end with an error.
#[track_caller]
fn refused(script: &str, why: &str) -> ShellResult {
    let started = std::time::Instant::now();
    let result = run(script);
    let shown: String = script.chars().take(80).collect();
    assert_ne!(result.exit_code, 0, "`{shown}` ran: {}", result.output);
    assert!(
        result.stderr.contains(why),
        "`{shown}` said: {}",
        result.stderr.chars().take(300).collect::<String>()
    );
    assert!(
        started.elapsed().as_secs() < 5,
        "`{shown}` took {:?}",
        started.elapsed()
    );
    result
}

/// `open`, repeated `depth` times, then `middle`, then `close` as often.
fn nest(open: &str, middle: &str, close: &str, depth: usize) -> String {
    format!("{}{middle}{}", open.repeat(depth), close.repeat(depth))
}

/// Every construct that recurses, as `(name, open, middle, close)`.
fn nesting_shapes() -> Vec<(&'static str, String, String, String)> {
    let s = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
    let shapes: Vec<(&'static str, (String, String, String))> = vec![
        ("parameter default", s("${a:-", "x", "}")),
        ("parameter default in quotes", s("\"${a:-", "x", "}\"")),
        ("parameter alternate", s("${HOME+", "x", "}")),
        ("parameter trim", s("${a#", "x", "}")),
        ("parameter replace", s("${a/x/", "y", "}")),
        ("[[ ( ]]", s("( ", "a", " )")),
        ("[[ ! ]]", s("! ", "a", "")),
        ("test !", s("! ", "1", "")),
        ("test (", s("\\( ", "1", " \\)")),
        ("arithmetic !", s("!", "1", "")),
        ("arithmetic -", s("- ", "1", "")),
        ("arithmetic ~", s("~", "1", "")),
        ("arithmetic (", s("(", "1", ")")),
        ("arithmetic ?:", s("1?", "1", ":0")),
        ("arithmetic =", s("a=", "1", "")),
        ("arithmetic **", s("2**", "1", "")),
        ("arithmetic ,(", s("1,(", "1", ")")),
        ("command substitution", s("$(echo ", "x", ")")),
        ("quoted command substitution", s("\"$(echo ", "x", ")\"")),
        ("process substitution", s("cat <(", "echo x", ")")),
        ("subshell", s("( ", "true", " )")),
        ("group", s("{ ", "true", "; }")),
        ("if", s("if true; then ", "true", "; fi")),
        ("if condition", s("if ", "true", "; then true; fi")),
        ("while", s("while ", "false", "; do true; done")),
        ("for", s("for i in 1; do ", "true", "; done")),
        ("case", s("case x in x) ", "true", ";; esac")),
        ("function definition", s("f() ", "{ true; }", "")),
        ("function keyword", s("function f ", "{ true; }", "")),
        ("negation", s("! ", "true", "")),
        ("pipeline of groups", s("{ true | ", "true", "; }")),
        ("and-or of groups", s("{ true && ", "true", "; }")),
        ("redirected group", s("{ ", "true", "; } >/dev/null")),
        ("arithmetic in substitution", s("$(( $(echo ", "1", ") ))")),
        ("arithmetic in parameter", s("$(( ${a:-", "1", "} ))")),
        ("parameter in test", s("$([ -n ${a:-", "x", "} ])")),
        ("brace list", s("{a,", "b", "}")),
        ("jq parens", s("(", "1", ")")),
        ("jq arrays", s("[", "1", "]")),
        ("jq objects", s("{a:", "1", "}")),
        ("jq if", s("if 1 then ", "1", " else 1 end")),
        ("jq try", s("try ", "1", "")),
        ("jq reduce", s("reduce 1 as $x (0; ", "1", ")")),
        ("jq interpolation", s("\"\\(", "1", ")\"")),
        ("jq pipe", s("1|", "1", "")),
        ("jq sum", s("1+", "1", "")),
        ("jq comma", s("1,", "1", "")),
        ("jq alternative", s("1//", "1", "")),
        ("jq path", s("", ".", "[0]")),
        ("jq optional", s("", ".", "?")),
        ("jq call", s("map(", ".", ")")),
        ("jq as", s("1 as $x | ", "1", "")),
        ("jq label", s("label $f | ", "1", "")),
    ];
    shapes
        .into_iter()
        .map(|(name, (open, middle, close))| (name, open, middle, close))
        .collect()
}

/// The script that holds a shape nested `depth` deep.
fn nested_script(name: &str, open: &str, middle: &str, close: &str, depth: usize) -> String {
    let body = nest(open, middle, close, depth);
    if name.starts_with("jq ") {
        // Single quotes: the shell passes the program on as it is.
        return format!("jq -n '{body}' >/dev/null");
    }
    match name {
        "[[ ( ]]" | "[[ ! ]]" => format!("[[ {body} ]]"),
        "test !" | "test (" => format!("test {body}; [ {body} ]"),
        n if n.starts_with("arithmetic")
            && n != "arithmetic in substitution"
            && n != "arithmetic in parameter" =>
        {
            format!("a=1; : $(({body})); (({body})); for (({body}; 0; {body})); do :; done")
        }
        n if n.starts_with("parameter") || n.contains("substitution") || n == "brace list" => {
            format!(": {body}")
        }
        _ => body,
    }
}

/// Shapes that repeat without nesting in the shell's sense: `! ! ! true`
/// is a loop in the parser, and a chain in a jq program (`1+1+1`, `try try
/// 1`) is bounded by the length of the program, not by counting levels.
fn is_chain(name: &str) -> bool {
    matches!(
        name,
        "negation"
            | "jq try"
            | "jq pipe"
            | "jq sum"
            | "jq comma"
            | "jq alternative"
            | "jq path"
            | "jq optional"
            | "jq as"
            | "jq label"
            | "jq if"
    )
}

#[test]
fn nesting_far_past_the_limit_is_an_error_not_a_crash() {
    for depth in [MAX_DEPTH + 1, 1_000, 20_000, 60_000] {
        for (name, open, middle, close) in nesting_shapes() {
            let script = nested_script(name, &open, &middle, &close, depth);
            if script.len() > Limits::default().max_script_bytes {
                continue;
            }
            let started = std::time::Instant::now();
            let result = run(&script);
            assert!(
                started.elapsed().as_secs() < 5,
                "{name} x {depth} took {:?}",
                started.elapsed()
            );
            let listed = name == "brace list" && depth < 10_000;
            if listed || is_chain(name) && (depth < 4_000 || !name.starts_with("jq ")) {
                // Allowed to run: what counts is that it came back.
                continue;
            }
            assert_ne!(result.exit_code, 0, "{name} x {depth} ran");
            let said: String = result.stderr.chars().take(300).collect();
            assert!(
                ["nested too deeply", "too long", "more than"]
                    .iter()
                    .any(|why| said.contains(why)),
                "{name} x {depth}: {said}"
            );
        }
    }
}

/// The limit is chosen for [`STACK_BYTES`]. Every shape, at the limit and
/// around it, has to fit in an eighth of that stack: then the real stack
/// leaves room for frames that grow, and for a caller that is itself deep.
#[test]
fn the_deepest_script_fits_the_stack_with_room() {
    let depths: Vec<usize> = [20, MAX_DEPTH / 2]
        .into_iter()
        .chain(MAX_DEPTH - 10..=MAX_DEPTH + 5)
        .collect();
    for (name, open, middle, close) in nesting_shapes() {
        for depth in &depths {
            let script = nested_script(name, &open, &middle, &close, *depth);
            let result = run_on(STACK_BYTES / 8, &script);
            if *depth <= 20 {
                assert!(
                    !result.stderr.contains("nested too deeply"),
                    "{name} x {depth}: {}",
                    result.stderr
                );
            }
        }
    }
}

#[test]
fn a_script_may_nest_to_a_useful_depth() {
    let nested = nest("$(echo ", "deep", ")", 50);
    assert_eq!(run(&format!("echo {nested}")).stdout, "deep\n");
    let nested = nest("${a:-", "deep", "}", 100);
    assert_eq!(run(&format!("echo {nested}")).stdout, "deep\n");
    let nested = nest("(", "7", ")", 50);
    assert_eq!(run(&format!("echo $(({nested}))")).stdout, "7\n");
    let nested = nest("( ", "-n a", " )", 100);
    assert_eq!(run(&format!("[[ {nested} ]] && echo yes")).stdout, "yes\n");
}

#[test]
fn recursion_at_run_time_ends_with_an_error() {
    refused("f() { f; }; f", "deep");
    refused("f() { echo $(f); }; f", "deep");
    refused("f() { g; }; g() { f; }; f", "deep");
    refused(
        &format!("{}true", "command ".repeat(20_000)),
        "nested too deeply",
    );
    refused(
        &format!("echo x | {}echo", "xargs ".repeat(20_000)),
        "nested too deeply",
    );
    refused(
        &format!("{}true", "f() ".repeat(20_000)),
        "nested too deeply",
    );
    // A variable that names itself, and a chain of them.
    for script in ["a=a+1; echo $((a))", "a=b; b=c; c=a; echo $((a))"] {
        let result = run(script);
        assert!(result.stderr.contains("too deeply"), "{}", result.stderr);
    }
}

#[test]
fn printf_sizes_are_checked_before_anything_is_allocated() {
    refused("printf '%100000000000000d' 1", "wide");
    refused("printf '%1000000000d' 1", "wide");
    refused("printf '%-1000000000s|' x", "wide");
    refused("printf '%*d' 1000000000 1", "wide");
    refused("printf '%.1000000000f' 1", "precision");
    refused("printf '%.99999999999999999999f' 1", "precision");
    refused("printf '%.*f' 1000000000 1", "precision");
    refused(
        "printf '%.1000000000s' x >/dev/null; printf '%5000000d' 1",
        "wide",
    );
    assert_eq!(
        run("printf '%5d|%-5d|%05d|%.3f|%.2s' 1 2 3 1.5 abc").stdout,
        "    1|2    |00003|1.500|ab"
    );
    assert_eq!(run("printf '%*d|%.*f' 4 1 1 2.55").stdout.len(), 8);
}

#[test]
fn numbers_at_the_edges_are_errors_not_panics() {
    for script in [
        "echo x | sed 's/x/y/99999999999999999999'",
        "echo x | sed 's/x/y/18446744073709551616'",
        "date -d '@9223372036854775807 +1 days'",
        "date -d '@-9223372036854775808 -1 days'",
        "date -d '@9223372036854775807'",
        "date -d '9223372036854775807 days'",
        "date -d '+9223372036854775807 years'",
        "date -d '99999999999-01-01'",
        "date -d '2024-01-01 +9223372036854775807 months'",
        "date -d @1 +%9223372036854775807Y",
        "echo {9223372036854775807..-9223372036854775808}",
        "echo {-9223372036854775808..9223372036854775807}",
        "echo {1..10..-9223372036854775808}",
        "echo {1..9223372036854775807..9223372036854775807}",
        "echo {a..z..9223372036854775807}",
        "echo $((-9223372036854775808 / -1)) $((-9223372036854775808 % -1))",
        "echo $((1 << 9223372036854775807)) $((1 >> -1)) $((2 ** 9223372036854775807))",
        "echo $((9223372036854775807 + 1)) $((-9223372036854775808 - 1)) $((- -9223372036854775808))",
        "echo $((9223372036854775807 * 9223372036854775807)) $((99999999999999999999))",
        "x=abc; echo ${x:9223372036854775807:9223372036854775807}",
        "x=abc; echo ${x:-9223372036854775808} ${x: -9223372036854775808:-9223372036854775808}",
        "x=abc; echo ${x:1:-9223372036854775808} ${x:99999999999999999999}",
        "echo abc | head -c 9223372036854775807; echo abc | head -n 9223372036854775807",
        "echo abc | head -n -9223372036854775808; echo abc | tail -n +9223372036854775807",
        "echo abc | tail -c 9223372036854775807; echo abc | tail -c +99999999999999999999",
        "echo é | head é; echo é | tail é; echo é | head -é; echo é | head -c 1",
        "echo abc | cut -c 9223372036854775807-; echo abc | cut -c 1-18446744073709551615",
        "echo abc | cut -d a -f 9223372036854775807,1-; echo abc | cut -c 0",
        "echo a b | xargs -n 9223372036854775807 echo; echo a | xargs -n 0 echo",
        "echo abc | tr a-z A-Z | tr -d '\\0-\\377'; echo abc | tr z-a x",
        "echo abc | sort -k 9223372036854775807; echo abc | sort -k 0 -t é",
        "echo abc | uniq -f 9223372036854775807 -s 9223372036854775807 -w 0",
        "echo abc | grep -m 9223372036854775807 -A 9223372036854775807 -B 9223372036854775807 a",
        "echo abc | sed -n '9223372036854775807p;0p;1,0p;$p'",
        "echo abc | sed '18446744073709551615,+9223372036854775807d'",
        "echo abc | wc -c; echo '[1]' | jq '.[9223372036854775807], .[-9223372036854775808]'",
        "echo '\"abc\"' | jq '.[9223372036854775807:], .[:-9223372036854775808]'",
        "sleep 9223372036854775807; sleep -1; sleep 1e308; sleep nan",
        "exit 9223372036854775807",
        "f() { return 99999999999999999999; }; f; shift 9223372036854775807; break 99999999999",
        "printf '%d %i %x %o %c %u %e\\n' 9223372036854775807 -9223372036854775808 -1 -1 '' -1 1e999",
        "printf '%d' 99999999999999999999; printf '%s %s' ; printf '%'; printf '%5'; printf '%.'",
        "base64 -d <<< '!!!!'; echo abc | base64 -w 9223372036854775807",
    ] {
        let result = run(script);
        assert!(
            !result.stderr.contains("stopped unexpectedly"),
            "`{script}`: {}",
            result.stderr
        );
    }
}

#[test]
fn expansion_cannot_multiply_past_the_buffer() {
    let limit = Limits::default().max_buffer_bytes;
    // A brace range next to a long word: counted before it is built.
    let long = "a".repeat(100_000);
    refused(&format!("echo {{1..10000}}{long}"), "more than");
    refused("echo {1..100000}", "more than");
    refused(&format!("echo {}", "{a,b}".repeat(40)), "more than");
    refused(&format!("echo {}", "{1..100}".repeat(10)), "more than");
    // A variable repeated in one word, and in many words.
    refused(
        &format!("x={}; echo {}", "a".repeat(100_000), "$x".repeat(100)),
        "more than",
    );
    refused(
        &format!("x={}; echo {}", "a".repeat(100_000), "$x ".repeat(100)),
        "more than",
    );
    // Doubling a variable: stops at the buffer.
    let result = run("x=aaaaaaaaaaaaaaaa; while true; do x=$x$x; done");
    assert_ne!(result.exit_code, 0);
    // Replacing every character with a long text.
    refused(
        &format!("x={0}; y={0}; : ${{x//a/$y}}", "a".repeat(10_000)),
        "more than",
    );
    refused(
        &format!("x={0}; echo $x | sed \"s/a/$x/g\"", "a".repeat(10_000)),
        "past",
    );
    refused(
        &format!(
            "x={}; echo $x | xargs -I@ echo {}",
            "a".repeat(10_000),
            "@".repeat(10_000)
        ),
        "",
    );
    // Many variables, and long names.
    let result = run("export a{1..9000}=1; export b{1..9000}=1");
    assert!(result.stderr.contains("variables"), "{}", result.stderr);
    // What a script can keep is a small multiple of the buffer.
    let result = run(&format!(
        "x={}; x=$x$x$x$x$x$x$x$x; x=$x$x$x$x$x$x$x$x; {}",
        "a".repeat(60_000),
        nest("( y=$x; ", "true", ")", 150)
    ));
    assert_ne!(result.exit_code, 0, "150 copies of {} bytes", limit);
    let result = run(&format!(
        "x={}; x=$x$x$x$x$x$x$x$x; x=$x$x$x$x$x$x$x$x; {}",
        "a".repeat(60_000),
        nest("echo $x $(", "true", ")", 150)
    ));
    assert_ne!(result.exit_code, 0);
}

#[test]
fn sets_and_paths_have_a_size() {
    refused("echo a | tr '\\0-\\U0010FFFF\\0-\\U0010FFFF' x", "");
    let name = "d/".repeat(100_000);
    let result = run(&format!(
        "mkdir -p /tmp/{name}; cd /tmp/{name}; echo x > /tmp/{name}x"
    ));
    assert_ne!(result.exit_code, 0);
    let result = run(&format!(
        "i=0; while [ $i -lt 2000 ]; do cd {}; i=$((i+1)); done; pwd | wc -c",
        "d".repeat(900)
    ));
    assert!(
        result.stdout.trim().parse::<usize>().unwrap_or(0) <= 2048,
        "{}",
        result.output.len()
    );
}

#[test]
fn a_jq_program_has_a_size_and_a_depth() {
    refused(
        &format!("jq -n '{}'", nest("[", "1", "]", 300)),
        "nested too deeply",
    );
    refused(
        &format!("jq -n '{}'", nest("[", "1", "]", 20_000)),
        "too long",
    );
    refused(
        &format!("jq -n '{}'", "1+".repeat(20_000) + "1"),
        "too long",
    );
    assert_eq!(
        run(&format!("jq -c -n '{}'", nest("[", "1", "]", 50))).exit_code,
        0
    );
    // Deeply nested data is data, not a program: it parses or it is refused.
    let result = run(&format!(
        "echo '{}' | jq -c . | wc -c",
        nest("[", "1", "]", 100_000)
    ));
    assert!(!result.stderr.contains("unexpectedly"), "{}", result.stderr);
}
