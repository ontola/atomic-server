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
    // That it ends at all, not how fast: a debug build on a busy machine
    // took over 5 s for what takes 0.1 s alone.
    assert!(
        started.elapsed().as_secs() < 60,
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
                started.elapsed().as_secs() < 60,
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

/// How far past the deadline one step may run on a quiet machine. The
/// longest thing that cannot be interrupted is one search of a pattern (see
/// `pattern.rs`), and an unoptimized build is several times slower than the
/// server's. A busy machine gets more, by as much as it is slower
/// (`pace.rs`): develop overshot 3 s by 1 to 2 s on a runner doing other
/// work. The steps run far longer than this without the deadline, which
/// `the_slow_steps_are_slow_without_a_deadline` measures.
fn tolerance() -> std::time::Duration {
    std::time::Duration::from_millis(3_000)
}

/// Scripts whose time goes into one command, or one expansion: the
/// deadline has to hold inside it, not only between commands.
fn slow_steps() -> Vec<(&'static str, String)> {
    // 4 MB of zeros, and the same in lines.
    let big = "x=$(printf '%04000000d' 0)";
    let lines = "printf '%0100d\\n' {1..9999} {1..9999} {1..9999} > /tmp/lines";
    let stars = "*0".repeat(40);
    let mut steps: Vec<(&'static str, String)> = vec![
        ("trim longest", format!("{big}; : ${{x##{stars}*1}}")),
        ("trim shortest", format!("{big}; : ${{x#{stars}*1}}")),
        ("trim suffix", format!("{big}; : ${{x%%1{stars}}} ${{x%1{stars}}}")),
        ("replace all", format!("{big}; : ${{x//0{stars}1/y}}")),
        ("replace each", format!("{big}; y=${{x//0/}}; echo ${{#y}}")),
        ("replace classes", format!("{big}; : ${{x//[!1][!1]*[!0]/y}}")),
        ("case", format!("{big}; case $x in {stars}*1) echo yes;; esac")),
        ("[[ == ]]", format!("{big}; [[ $x == {stars}*1 ]]")),
        ("[[ =~ ]]", format!("{big}; [[ $x =~ ^(0|00)*1$ ]]")),
        ("[[ =~ ]] heavy", format!("{big}; [[ $x =~ (0|1)*0(0|1){{20}}2 ]]")),
        ("grep heavy", format!("{big}; echo $x | grep -cE '(0|1)*0(0|1){{20}}2'")),
        ("grep classes", format!("{big}; echo $x | grep -cE '(\\w|\\d)*\\w{{12}}x'")),
        ("grep -o", format!("{big}; echo $x | grep -oE '.*x|0' | wc -l")),
        ("grep -o lines", format!("{lines}; grep -oE '(.*x|0)' /tmp/lines | wc -l")),
        ("sed g", format!("{big}; echo $x | sed -E 's/(.*x|0)/y/g' | wc -c")),
        ("sed nth", format!("{big}; echo $x | sed -E 's/(.*x|0)/y/3999999' | wc -c")),
        (
            "sed commands",
            format!("{lines}; sed '{}' /tmp/lines | wc -l", "s/1/2/;s/2/1/;".repeat(15_000)),
        ),
        (
            "sed addresses",
            format!("{lines}; sed -n '{}' /tmp/lines | wc -l", "/x.*y.*z/p;".repeat(20_000)),
        ),
        ("sort keys", format!("{lines}; sort -t0 {} /tmp/lines | wc -l", "-k2,90 ".repeat(16))),
        ("sort -V", format!("{lines}; sort -V /tmp/lines /tmp/lines /tmp/lines | wc -l")),
        ("sort -f", format!("{big}; printf '%s\\n' $x $x | sort -f | wc -l")),
        (
            "cut ranges",
            format!(
                "{lines}; cut -c {} /tmp/lines | wc -l",
                (1..40_000).map(|n| (n * 2).to_string()).collect::<Vec<_>>().join(",")
            ),
        ),
        ("tr sets", format!("{big}; echo $x | tr '\\001-\\U0000FFFF' '\\002-\\U0000FFFF' | wc -c")),
        ("tr squeeze", format!("{big}; echo $x | tr -cs '\\001-\\U0000FFFF' x | wc -c")),
        ("IFS", format!("{big}; IFS=$(printf '%s' {{1..10000}}); for w in $x; do :; done")),
        ("uniq", format!("{lines}; uniq -c /tmp/lines /tmp/lines | wc -l")),
        ("wc", format!("{big}; echo $x $x | wc -w")),
        ("substrings", format!("{big}; : {}", "${x:1:1}".repeat(20_000))),
        ("lengths", format!("{big}; : {}", "${#x}".repeat(40_000))),
        ("upper case", format!("{big}; : {}", "${x^^}${x,,}".repeat(2_000))),
        ("printf again", format!("printf '{}%.0s' {{1..10000}}", "%%".repeat(50_000))),
        ("printf fields", "printf '%0999999d%.0s' {1..10000} | wc -c".to_string()),
        (
            "arithmetic chain",
            format!(
                "a='{0}'; b='{1}'; c='{2}'; d='{3}'; e='{4}'; f=1; echo $((a))",
                "b+".repeat(4_000) + "b",
                "c+".repeat(4_000) + "c",
                "d+".repeat(4_000) + "d",
                "e+".repeat(4_000) + "e",
                "f+".repeat(4_000) + "f",
            ),
        ),
        ("unclosed $((", "echo $((1) ) ".repeat(15_000)),
        ("here-documents", format!("cat {}\nA\n", "<<A ".repeat(60_000))),
        ("word of quotes", format!("echo {}", "\"\"''".repeat(60_000))),
        ("comment", format!("#{}\n", "#".repeat(250_000))),
        ("jq range", "jq -n '[range(1e9)] | length'".to_string()),
        ("jq loop", "jq -n 'last(repeat(1))'".to_string()),
        (
            "jq match g",
            "jq -n '[range(200000)] | map(tostring) | join(\"\") | [match(\"(.*x)|9\"; \"g\")] | length'"
                .to_string(),
        ),
        (
            "jq gsub",
            format!("{big}; echo $x | jq -R 'gsub(\"(?<a>.*x)|0\"; \"y\") | length'"),
        ),
        (
            "jq heavy test",
            format!("{big}; echo $x | jq -R 'test(\"(0|1)*0(0|1){{20}}2\")'"),
        ),
        (
            "jq many patterns",
            "jq -n '[range(100000) | tostring | test(\"(a|b)*\" + . + \"{50}\")] | length'".to_string(),
        ),
        (
            "jq groups",
            format!(
                "{big}; echo $x | jq -R '[match(\"{}0*{}\"; \"g\")] | length'",
                "(".repeat(100),
                ")".repeat(100)
            ),
        ),
        ("jq sort", "jq -n '[range(1500000) | -.] | sort | length'".to_string()),
        ("jq twice", "jq -n '[range(1e9)] | length'; jq -n '[range(1e9)] | length'".to_string()),
        (
            "xargs",
            format!("{lines}; xargs -n 1 echo < /tmp/lines | wc -l"),
        ),
        (
            "case patterns",
            format!("{big}; case $x in {}1) echo yes;; esac", "*0*0*1|".repeat(30_000)),
        ),
        (
            "sed many commands",
            format!("{lines}; sed -n '{}' /tmp/lines | wc -l", "/x.*y.*z/p;".repeat(100)),
        ),
        (
            "many globs",
            format!(": > /tmp/f; echo /tmp/*{{1..9000}}{}", "x".repeat(400)),
        ),
        ("glob files", format!("for i in {{1..60}}; do : > /tmp/$i; done; echo /tmp/{stars}{stars}{stars}*x")),
    ];
    // One file, named as often as a script has room for.
    let often = "f ".repeat(30_000);
    for (name, command) in [
        ("cat a file often", "cat"),
        ("cat -n a file often", "cat -n"),
        ("wc a file often", "wc"),
        ("ls a file often", "ls -l"),
        ("sed -i a file often", "sed -i s/0/1/g"),
    ] {
        steps.push((
            name,
            format!("printf '%01500000d' 1 > f; {command} {often} >/dev/null"),
        ));
    }
    // A set of class openers that never close: found by the property test.
    steps.push((
        "tr set of [[:",
        "x=$(printf '%01000000d' 0); y=$(echo $x | sed 's|0|[[:|g'); echo a | tr -d \"$y\"".into(),
    ));
    steps.push((
        "tee a file often",
        format!("printf '%0500000d' 1 | tee {often} >/dev/null"),
    ));
    // Lines that each take a pattern long, but not too long to be refused:
    // the clock has to be read between two of them, not every 64th.
    let mut seed = 5u64;
    let bits: String = (0..60_000)
        .map(|_| {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            if seed >> 63 == 0 {
                '0'
            } else {
                '1'
            }
        })
        .collect();
    let heavy_lines = format!("x={bits}; printf '%s\\n' {} > /tmp/l", "$x ".repeat(64));
    steps.push((
        "grep heavy lines",
        format!("{heavy_lines}; grep -cE '(0|1)*0(0|1){{300}}2' /tmp/l"),
    ));
    steps.push((
        "sed heavy addresses",
        format!("{heavy_lines}; sed -n -E '/(0|1)*0(0|1){{300}}2/p' /tmp/l | wc -l"),
    ));
    // Patterns as long as a variable, made of what a pattern reader looks
    // ahead for.
    for (name, unit) in [("[", "["), ("[:", "[:"), ("{", "{"), ("[a-", "[a-")] {
        let long = format!(
            "x=$(printf '%0{}d' 0); y=$(echo $x | sed 's/0/{unit}/g')",
            3_900_000 / unit.len()
        );
        steps.push((
            match name {
                "[" => "patterns of [",
                "[:" => "patterns of [:",
                "{" => "patterns of {",
                _ => "patterns of [a-",
            },
            format!(
                "{long}; echo a | grep -E \"$y\"; echo a | sed \"s/$y/b/\"; [[ a == $y ]]; case a in $y) :;; esac; : ${{y#$y}} ${{y//$y/}}"
            ),
        ));
        let short = unit.repeat(9_000 / unit.len());
        steps.push((
            match name {
                "[" => "shorter patterns of [",
                "[:" => "shorter patterns of [:",
                "{" => "shorter patterns of {",
                _ => "shorter patterns of [a-",
            },
            format!(
                "y='{short}'; echo a | grep -E \"$y\"; echo a | sed \"s/$y]/b/\"; [[ a == $y ]]; case a in $y]) :;; esac; : ${{y#$y}} ${{y//$y]/}}"
            ),
        ));
    }
    steps.push(("a word of {", format!("echo {}}}", "{".repeat(250_000))));
    steps.push((
        "brace product",
        format!("echo {}", "{0,1}".repeat(13)) + &"{a,b}".repeat(3),
    ));
    steps
}

#[test]
fn one_slow_step_ends_within_the_deadline() {
    let limits = Limits {
        max_millis: 1_000,
        ..Limits::default()
    };
    let mut slowest = (std::time::Duration::ZERO, "");
    for (name, script) in slow_steps() {
        let pace = super::pace::Pace::start();
        let started = std::time::Instant::now();
        let result = run_with(&script, limits.clone());
        let took = started.elapsed();
        let most = std::time::Duration::from_millis(1_000) + pace.allow(tolerance());
        if took > slowest.0 {
            slowest = (took, name);
        }
        println!(
            "STEP {name}: {took:?}, exit {}: {}",
            result.exit_code,
            result
                .stderr
                .chars()
                .take(100)
                .collect::<String>()
                .replace('\n', " ")
        );
        assert!(
            took < most,
            "{name} took {took:?}, allowed {most:?}: {}",
            result.stderr.chars().take(200).collect::<String>()
        );
    }
    println!("STEP slowest: {} at {:?}", slowest.1, slowest.0);
}

/// What gives `one_slow_step_ends_within_the_deadline` its meaning: given
/// 20 s instead of 1 s, a step either ends at a limit of its own well within
/// what that test allows (which is as good as the deadline), or runs at
/// least half again as long as that test allows, so that there it was
/// stopped and not just quick. A step in between would pass that test whether the
/// deadline held or not. Takes minutes, so it runs by hand:
/// `cargo test -p atomic_lib --features db-redb,shell --lib the_slow_steps -- --ignored --nocapture`
#[test]
#[ignore = "takes minutes; run by hand after changing slow_steps or tolerance"]
fn the_slow_steps_are_slow_without_a_deadline() {
    let limits = Limits {
        max_millis: 20_000,
        ..Limits::default()
    };
    let allowed = std::time::Duration::from_millis(1_000) + tolerance();
    let mut between = Vec::new();
    for (name, script) in slow_steps() {
        let pace = super::pace::Pace::start();
        let started = std::time::Instant::now();
        run_with(&script, limits.clone());
        let took = started.elapsed();
        println!("STEP given 20 s, {name}: {took:?}");
        let quick = pace.allow(std::time::Duration::from_millis(1_500));
        if took > quick && took < allowed.mul_f64(1.5) {
            between.push(format!("{name} ({took:?})"));
        }
    }
    assert!(between.is_empty(), "neither quick nor slow: {between:?}");
}

/// `|`, `;` and `&` start no word inside `[[ ]]`: the parser used to go
/// round on them for ever, growing its list of words until memory ran out.
#[test]
fn a_stray_operator_in_a_condition_is_a_syntax_error() {
    for script in [
        "[[ a | b ]]",
        "[[ a ; ]]",
        "[[ a & b ]]",
        "[[ a =~ b | c ]]",
        "for i in a | b; do :; done",
        "for i in a ) b; do :; done",
        "for i in a & b; do :; done",
        "for i in < b; do :; done",
        "case x in ) for i in $'\\'{1..3}x in) :;; esac",
    ] {
        let result = run(script);
        assert_eq!(result.exit_code, 2, "{script}: {}", result.output);
        assert!(
            result.stderr.contains("syntax error"),
            "{script}: {}",
            result.stderr
        );
    }
    assert_eq!(run("[[ ab =~ ^(a|b)+$ ]] && echo yes").stdout, "yes\n");
    assert_eq!(run("[[ ab =~ (a|b){2} ]] && echo yes").stdout, "yes\n");
    assert_eq!(
        run("[[ ( a == a ) && ! ( a == b ) ]] && echo yes").stdout,
        "yes\n"
    );
}

/// Text that is small as text and large as values: `jq` weighs its input
/// as it reads it, before a program runs.
#[test]
fn jq_weighs_its_input() {
    let big = "x=$(printf '%04000000d' 0)";
    let half = "x=$(printf '%02000000d' 0)";
    for script in [
        format!("{big}; echo $x | tr 0 '\\n' | jq -R . | wc -l"),
        format!("{half}; echo $x | sed 's/0/0,/g; s/^/[/; s/,$/]/' | jq length"),
        format!("{half}; echo $x | sed 's/0/0 /g' | jq -c . | wc -l"),
    ] {
        let result = run(&script);
        assert!(
            result.stderr.contains("more than jq takes"),
            "{}",
            result.stderr
        );
    }
    assert_eq!(
        run("printf '%s\\n' {1..5000} | jq -s length").stdout,
        "5000\n"
    );
}

/// One file can be named thousands of times in one command. What reads
/// its files into one text takes no more than a buffer holds: thirty
/// thousand times half a megabyte is fifteen gigabytes.
#[test]
fn a_file_named_often_is_not_read_into_one_text() {
    let often = "f ".repeat(30_000);
    for command in [
        "sort",
        "grep -c 1",
        "cut -c 1",
        "head -n 1",
        "tail -n 1",
        "base64",
        "sed -n 1p",
        "jq .",
    ] {
        let result = run(&format!(
            "printf '%0500000d' 1 > f; {command} {often} | wc -c"
        ));
        assert!(
            result.stderr.contains("hold more than"),
            "{command}: {}",
            result.stderr.chars().take(300).collect::<String>()
        );
    }
    let result = run(&format!(
        "printf '%0500000d' 1 > f; jq -n {} '$a | length'",
        "--rawfile a f ".repeat(4_000)
    ));
    assert!(
        result.stderr.contains("hold more than"),
        "{}",
        result.stderr
    );
    let result = run(&format!(
        "echo '[1]' > f; jq -n {} '$a | length'",
        "--slurpfile a f ".repeat(4_000)
    ));
    assert_eq!(result.stdout, "1\n", "{}", result.stderr);
    // A few files, and one named a few times, are read as before.
    assert_eq!(
        run("printf 'b\\na\\n' > f; printf 'c\\n' > g; sort f g f | tr -d '\\n'; grep -c a f g f | tr '\\n' ' '; cat f g | jq -R . | wc -l")
            .stdout,
        "aabbcf:1 g:0 f:1 3\n"
    );
}

/// `xargs` takes no more items than a command line holds, and what `jq`
/// finds or prints is counted while it is made, not afterwards.
#[test]
fn lists_made_from_data_are_counted_as_they_grow() {
    let half = "x=$(printf '%02000000d' 0)";
    let big = "x=$(printf '%04000000d' 0)";
    refused(
        &format!("{half}; echo $x | sed 's/0/a /g' | xargs -n 1 echo | wc -l"),
        "more items",
    );
    refused(
        &format!("{half}; echo $x | tr 0 '\\n' | sed 's/^/a/' | xargs -I@ echo @"),
        "more items",
    );
    refused(
        &format!("{big}; echo $x | sed 's/00/a0/g' | xargs -d 0 echo"),
        "more items",
    );
    assert_eq!(
        run("printf '%s\\n' a b c | xargs -n 2 echo; echo | xargs echo none; echo | xargs -n 2 echo none")
            .stdout,
        "a b\nc\nnone\n"
    );
    for program in [
        "[match(\"0\"; \"g\")] | length",
        "[match(\"\"; \"g\")] | length",
        "[scan(\"0\")] | length",
        "split(\"0\"; \"g\") | length",
        "[splits(\"0\")] | length",
        "gsub(\"0\"; \"00000\") | length",
    ] {
        let result = run(&format!("{big}; echo $x | jq -R '{program}'"));
        assert!(
            result.stderr.contains("grew larger"),
            "{program}: {}",
            result.output
        );
    }
    assert_eq!(
        run("echo a1b22c | jq -R -c '[match(\"[0-9]+\"; \"g\").string], split(\"[0-9]+\"; \"g\")'")
            .stdout,
        "[\"1\",\"22\"]\n[\"a\",\"b\",\"c\"]\n"
    );
    // A million numbers 250 levels deep: small as a value, gigabytes when
    // every one is indented 250 times.
    for option in ["--indent 7", "--tab", ""] {
        let result = run(&format!(
            "x=$(printf '%0900000d' 0 | sed 's/0/1,/g'); echo '{}'\"$x\"'1{}' | jq {option} . | wc -c",
            "[".repeat(250),
            "]".repeat(250)
        ));
        assert!(
            result.stderr.contains("output is larger"),
            "{option}: {}",
            result.output
        );
    }
}

/// jq keeps whole numbers exact and takes a text apart into values many
/// times its size: each of these ran for minutes or took gigabytes.
#[test]
fn jq_numbers_and_pieces_have_a_size() {
    let big = "x=$(printf '%04000000d' 0)";
    let cases: Vec<(String, &str)> = vec![
        (
            "jq -n 'reduce range(40) as $i (3; . * .)'".into(),
            "1024 bits",
        ),
        (
            "jq -n 'reduce range(100000) as $i (1; . * 1000000007) | tostring | length'".into(),
            "1024 bits",
        ),
        (format!("{big}; echo 1$x | jq ."), "digits"),
        (format!("{big}; echo 1$x | jq -R 'tonumber'"), ""),
        (format!("{big}; echo 1$x | jq -R 'fromjson'"), "too long"),
        (
            "x=$(printf '%0900000d' 0); echo \"[1$x]\" | jq -R 'fromjson'".into(),
            "digits",
        ),
        (
            "printf '%0300d' 0 | sed 's/0/[/g' | jq -R 'fromjson'".into(),
            "nests",
        ),
        (
            format!("{big}; echo $x | jq -R 'split(\"\") | length'"),
            "grew larger",
        ),
        (
            format!("{big}; echo $x | jq -R '. / \"0\" | length'"),
            "grew larger",
        ),
        (
            format!("{big}; echo $x | jq -R 'explode | length'"),
            "too long",
        ),
        (
            format!("{big}; echo $x | jq -R 'indices(\"0\") | length'"),
            "too long",
        ),
        (
            format!(
                "{big}; echo $x | jq -R '\"{}\" | length'",
                "\\(.)".repeat(2000)
            ),
            "larger than",
        ),
    ];
    for (script, why) in cases {
        let started = std::time::Instant::now();
        let result = run(&script);
        let shown: String = script.chars().take(90).collect();
        assert_ne!(result.exit_code, 0, "{shown}: {}", result.output);
        assert!(result.stderr.contains(why), "{shown}: {}", result.stderr);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(60),
            "{shown}: took {:?}",
            started.elapsed()
        );
    }
    // What stays possible.
    assert_eq!(
        run("echo '\"a,b\"' | jq -c '. / \",\", explode, indices(\"b\"), (\"[1,2]\" | fromjson), \"\\(.)-\\(.)\"'; jq -n '100000000000000000000 * 100000000000000000000, (\"12\" | tonumber)'")
            .stdout,
        "[\"a\",\"b\"]\n[97,44,98]\n[2]\n[1,2]\n\"a,b-a,b\"\n10000000000000000000000000000000000000000\n12\n"
    );
}

/// Every value is within its limit, and a program keeps thousands of them:
/// in a collection that is weighed when it is done, as keys of a sort, in
/// the variables of a recursion, in an object that grows by assignment.
/// Each of these held 1 to 3 GiB. What a script holds is measured.
#[test]
fn a_script_that_holds_too_much_is_stopped() {
    assert!(crate::shell::counted(), "the tests count allocations");
    // Serialize once, then copy with a distinct suffix: repeating `tojson`
    // can hit the time limit before the memory limit on a slower CPU.
    for program in [
        "[range(3000) | \"x\" * 1000000] | length",
        "[range(3000)] | sort_by(\"x\" * 1000000) | length",
        "[range(3000)] | group_by(\"x\" * 1000000) | length",
        "[range(3000)] | unique_by(\"\\(.)\" + \"x\" * 1000000) | length",
        "[range(3000)] | .[] |= (\"x\" * 1000000) | length",
        "[range(3000)] | map_values(\"x\" * 1000000) | length",
        "[range(100000)] as $a | ($a | tojson) as $text | reduce range(3000) as $i ({}; .[\"\\($i)\"] = ($text + \"\\($i)\")) | length",
        "[range(100000)] as $a | ($a | tojson) as $text | [range(3000) | ($text + \"\\(.)\")] | length",
        "reduce range(12000) as $i (1; [.]) | [paths] | length",
        "[limit(3000; repeat(\"x\" * 1000000))] | length",
        "[foreach range(20000) as $i ([]; . + [$i])] | length",
        "try ([range(3000) | \"x\" * 1000000] | length) catch ([range(3000) | \"y\" * 1000000] | length)",
    ] {
        let started = std::time::Instant::now();
        let before = crate::shell::held();
        // Time enough to reach the memory limit on a busy machine; the
        // deadline has a test of its own.
        let limits = Limits {
            max_millis: 120_000,
            ..Limits::default()
        };
        let result = run_with(&format!("jq -n '{program}'"), limits);
        assert_ne!(result.exit_code, 0, "{program}: {}", result.output);
        assert!(
            result.stderr.contains("holds more than")
                || result.stderr.contains("grew larger")
                || result.stderr.contains("step budget")
                // `[paths]` on a deep array builds its paths slowly; on a
                // busy CI machine the time limit can stop it first.
                || (program.contains("[paths]") && result.stderr.contains("ran out of time")),
            "{program}: {}",
            result.stderr
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(60),
            "{program}: {:?}",
            started.elapsed()
        );
        // Nothing of it stays behind on this thread.
        assert!(
            crate::shell::held().saturating_sub(before) < 8 << 20,
            "{program}"
        );
    }
    // What stays possible: sixteen values of a megabyte, sorted by one.
    assert_eq!(
        run("jq -n '[range(16) | \"x\" * 1000000] | sort_by(length) | map(length) | add'").stdout,
        "16000000\n"
    );
}
