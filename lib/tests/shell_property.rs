//! A property test for the agent shell: scripts nobody wrote by hand.
//!
//! Scripts come from a grammar (commands, pipes, loops, expansions) and from
//! generators made to hurt: deep nesting, numbers at the ends of an `i64`,
//! long words with globs, brace ranges, `printf` formats, heavy patterns, jq
//! programs, and all of those with characters dropped, doubled and swapped.
//! Whatever the script, `Shell::run` has to
//!
//! - come back: no panic, no stack overflow, no abort;
//! - come back in time: the deadline plus a tolerance;
//! - stay small: what it allocates at its peak, and what it returns.
//!
//! The seed is fixed, so a failure repeats. For a longer run:
//!
//! ```sh
//! SHELL_PROPERTY_CASES=200000 SHELL_PROPERTY_SEED=7 \
//!   cargo test --release -p atomic_lib --features db-redb,shell --test shell_property -- --nocapture
//! ```
//!
//! The script that is running is written to
//! `target/tmp/shell_property_last.sh` first: when the process dies, that
//! is the one. `SHELL_PROPERTY_SCRIPT=<file>` runs one script from a file,
//! with `SHELL_PROPERTY_MILLIS` and `SHELL_PROPERTY_SCRIPT_BYTES` when set.

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use atomic_lib::shell::{on_stack, Limits, NoHost, Shell, ShellResult, MAX_DEPTH};

/// Counts the bytes that are allocated, and remembers the most.
struct Counting;

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let pointer = System.alloc(layout);
        if !pointer.is_null() {
            let live = LIVE.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            PEAK.fetch_max(live, Ordering::Relaxed);
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        System.dealloc(pointer, layout);
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let moved = System.realloc(pointer, layout, size);
        if !moved.is_null() {
            if size >= layout.size() {
                let more = size - layout.size();
                let live = LIVE.fetch_add(more, Ordering::Relaxed) + more;
                PEAK.fetch_max(live, Ordering::Relaxed);
            } else {
                LIVE.fetch_sub(layout.size() - size, Ordering::Relaxed);
            }
        }
        moved
    }
}

// The shell's own count per thread, as a server installs it, around the
// test's count of everything.
#[global_allocator]
static ALLOCATOR: atomic_lib::shell::Counted<Counting> = atomic_lib::shell::Counted(Counting);

/// The time one script gets. Short, so that many fit in a test run; the
/// deadline code is the same at any length.
const MILLIS: i64 = 300;

/// The most a script may hold at its peak, above what the test held before
/// it. The limits allow 4 MiB per buffer; a command may hold its input, its
/// output and an index over them (`sort` keeps 16 bytes per line, `jq` 16 or
/// more per value), and a few buffers wait while it runs.
const MAX_PEAK_BYTES: usize = 320 << 20;

fn limits() -> Limits {
    // `SHELL_PROPERTY_MILLIS` and `SHELL_PROPERTY_SCRIPT_BYTES`: other
    // limits, to look at one script as the server (10000, 65536) or the
    // defaults (20000, 262144) would run it.
    let number = |name: &str| std::env::var(name).ok().and_then(|n| n.parse::<i64>().ok());
    Limits {
        max_millis: number("SHELL_PROPERTY_MILLIS").unwrap_or(MILLIS),
        max_script_bytes: number("SHELL_PROPERTY_SCRIPT_BYTES")
            .and_then(|bytes| usize::try_from(bytes).ok())
            .unwrap_or(64 * 1024),
        ..Limits::default()
    }
}

/// How far past the deadline a script may come back: the longest step that
/// cannot be interrupted, with room for a busy machine.
fn tolerance() -> Duration {
    Duration::from_millis(if cfg!(debug_assertions) { 4_000 } else { 2_000 })
}

/// SplitMix64: small, and the same everywhere.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }

    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }

    fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
        items[self.below(items.len())]
    }
}

const NUMBERS: &[&str] = &[
    "0",
    "1",
    "-1",
    "2",
    "7",
    "10",
    "64",
    "255",
    "1000",
    "65536",
    "100000",
    "4194304",
    "4194305",
    "1000000000",
    "2147483647",
    "2147483648",
    "4294967296",
    "9223372036854775807",
    "-9223372036854775808",
    "9223372036854775808",
    "18446744073709551615",
    "18446744073709551616",
    "99999999999999999999999999",
    "1e308",
    "1e999",
    "-0",
    "0x7fffffffffffffff",
    "07",
    "1.5",
    "nan",
    "",
];

const NAMES: &[&str] = &[
    "a", "b", "x", "y", "n", "IFS", "HOME", "1", "@", "#", "?", "*",
];

const PATTERNS: &[&str] = &[
    "a",
    ".",
    ".*",
    "^$",
    "(a|b)*a(a|b){20}c",
    "(a|b)*a(a|b){200}c",
    "(a*)*b",
    "(.*)*(.*)*x",
    "(.*x)|0",
    "\\w+@\\w+",
    "(\\w|\\d)*\\w{12}x",
    "[0-9]+",
    "[^a]*",
    "(a{1000}){1000}",
    "a{99999999999}",
    "\\pL{50}",
    "(",
    "[",
    "\\",
    "*",
    "x*",
    "0*",
    "",
    "é",
    "(?i)A",
    "\\b",
    "a|",
    "((((((((((a))))))))))",
];

const GLOBS: &[&str] = &[
    "*",
    "?",
    "*a*",
    "*0*0*0*1",
    "[a-z]*",
    "[!0]",
    "[z-a]",
    "[",
    "\\*",
    "*/",
    ".*",
    "a*b*c*d*e*",
    "[[:digit:]]*",
    "*é",
    "",
];

const JQ: &[&str] = &[
    ".",
    ".[]",
    "length",
    "[range(N)] | length",
    "[range(N; N; N)]",
    "[limit(N; repeat(1))] | length",
    "last(repeat(1))",
    "[range(N)] | map(tostring) | join(\"\") | [match(\"P\"; \"g\")] | length",
    "test(\"P\")",
    "gsub(\"P\"; \"xx\")",
    "[splits(\"P\")] | length",
    "sub(\"(?<a>P)\"; \"\\(.a)\\(.a)\")",
    "\"x\" * N | length",
    "[range(N)] | sort_by(-.) | group_by(. % 7) | map(length)",
    "reduce range(N) as $i (\"a\"; . + .) | length",
    "[range(N)] | combinations(3)",
    "def f: f; f",
    "[.[] | tostring] | add",
    "until(false; . + 1)",
    "[recurse(. + 1; . < N)] | length",
    "tojson | fromjson",
    "ascii_downcase | explode | implode",
    "path(..)",
    "getpath([\"a\", N])",
    ".[N:N]",
    ".[N]",
    "env, $ENV, input, inputs, now, halt",
    "@base64, @uri, @csv, @json",
    "limit(N; .[])",
    "indices(\"\")",
    "[paths] | length",
    "to_entries | from_entries",
    "walk(.)",
    "tostring | ltrimstr(\"a\") | split(\"\") | length",
    "N as $x | [range($x)] | map(. * $x) | add",
    "[range(N)] | map([range(N)]) | length",
    "(",
    "1 +",
];

const FORMATS: &[&str] = &[
    "%s",
    "%d",
    "%5d",
    "%-5s",
    "%05d",
    "%.3f",
    "%x",
    "%o",
    "%c",
    "%b",
    "%%",
    "%Nd",
    "%.Nf",
    "%*d",
    "%.*s",
    "%-Ns|",
    "%N.Ns",
    "%",
    "%.",
    "%N",
    "\\n",
    "\\x41",
    "\\0101",
    "\\uNNNN",
    "%q",
    "%e",
    "%0Nd",
    "%+d",
    "% d",
    "%#x",
    "%Ns%Ns%Ns",
];

struct Gen {
    rng: Rng,
}

impl Gen {
    fn number(&mut self) -> String {
        if self.rng.chance(60) {
            self.rng.pick(NUMBERS).to_string()
        } else {
            let digits = 1 + self.rng.below(22);
            (0..digits)
                .map(|_| char::from(b'0' + self.rng.below(10) as u8))
                .collect()
        }
    }

    /// A template with every `N` replaced by a number and `P` by a pattern.
    fn fill(&mut self, template: &str) -> String {
        let mut out = String::new();
        for c in template.chars() {
            match c {
                'N' => out.push_str(&self.number()),
                'P' => out.push_str(&self.rng.pick(PATTERNS).replace('\\', "\\\\")),
                other => out.push(other),
            }
        }
        out
    }

    fn name(&mut self) -> &'static str {
        self.rng.pick(NAMES)
    }

    fn literal(&mut self) -> String {
        match self.rng.below(12) {
            0 => self.number(),
            1 => self.rng.pick(GLOBS).to_string(),
            2 => "a".repeat(1 + self.rng.below(2000)),
            3 => format!("/tmp/{}", self.rng.pick(&["f", "g", "big", "d/e", "*"])),
            4 => self
                .rng
                .pick(&["é", "ß", "日本", "\u{1F600}", "a\u{301}"])
                .to_string(),
            5 => self
                .rng
                .pick(&["-n", "-c", "-e", "-r", "--", "-", "-9", "+5"])
                .to_string(),
            _ => self
                .rng
                .pick(&["a", "b", "foo", "bar", "x y", "0", "1"])
                .replace(' ', "_"),
        }
    }

    fn arith(&mut self, depth: usize) -> String {
        if depth == 0 || self.rng.chance(35) {
            return match self.rng.below(4) {
                0 => self.name().to_string(),
                1 => format!("${}", self.name()),
                _ => self.number(),
            };
        }
        let a = self.arith(depth - 1);
        let b = self.arith(depth - 1);
        match self.rng.below(12) {
            0 => format!("({a})"),
            1 => format!("-{a}"),
            2 => format!("!{a}"),
            3 => format!("{a} ? {b} : {a}"),
            4 => format!("x = {a}"),
            5 => format!(
                "x{}{a}",
                self.rng.pick(&["+=", "-=", "*=", "/=", "%=", "<<=", ">>="])
            ),
            6 => format!("x++ + ++x - {a}"),
            _ => format!(
                "{a} {} {b}",
                self.rng.pick(&[
                    "+", "-", "*", "/", "%", "**", "<<", ">>", "&", "|", "^", "&&", "||", "<", ">",
                    "==", "!=", ","
                ])
            ),
        }
    }

    fn brace(&mut self) -> String {
        match self.rng.below(6) {
            0 => format!("{{{}..{}}}", self.number(), self.number()),
            1 => format!(
                "{{{}..{}..{}}}",
                self.number(),
                self.number(),
                self.number()
            ),
            2 => "{a,b}".repeat(1 + self.rng.below(30)),
            3 => format!("{{a..{}}}", self.rng.pick(&["z", "A", "é", "0", "zz"])),
            4 => format!(
                "{{1..{}}}{}",
                1 + self.rng.below(20_000),
                "x".repeat(self.rng.below(3000))
            ),
            _ => format!(
                "{{{},{{{},{}}}}}",
                self.literal(),
                self.literal(),
                self.literal()
            ),
        }
    }

    fn param(&mut self, depth: usize) -> String {
        let name = self.name();
        let word = if depth > 0 {
            self.word(depth - 1)
        } else {
            self.literal()
        };
        match self.rng.below(18) {
            0 => format!("${name}"),
            1 => format!("${{{name}}}"),
            2 => format!("${{{name}:-{word}}}"),
            3 => format!("${{{name}:={word}}}"),
            4 => format!("${{{name}:+{word}}}"),
            5 => format!("${{{name}:?{word}}}"),
            6 => format!("${{#{name}}}"),
            7 => format!("${{{name}#{}}}", self.rng.pick(GLOBS)),
            8 => format!("${{{name}##{}}}", self.rng.pick(GLOBS)),
            9 => format!("${{{name}%{}}}", self.rng.pick(GLOBS)),
            10 => format!("${{{name}%%{}}}", self.rng.pick(GLOBS)),
            11 => format!("${{{name}/{}/{word}}}", self.rng.pick(GLOBS)),
            12 => format!("${{{name}//{}/{word}}}", self.rng.pick(GLOBS)),
            13 => format!("${{{name}:{}:{}}}", self.number(), self.number()),
            14 => format!("${{{name}: -{}}}", self.number()),
            15 => format!("${{{name}^^}}${{{name},,}}"),
            16 => format!("${{!{name}}}${{{name}[0]}}"),
            _ => format!("${{{name}:-${{{name}:-${{{name}:-{word}}}}}}}"),
        }
    }

    fn word(&mut self, depth: usize) -> String {
        let mut out = String::new();
        for _ in 0..1 + self.rng.below(3) {
            let part = match self.rng.below(if depth == 0 { 6 } else { 12 }) {
                0 | 1 => self.literal(),
                2 => format!("'{}'", self.literal()),
                3 => format!("\"{} ${}\"", self.literal(), self.name()),
                4 => self.brace(),
                5 => format!(
                    "$'{}'",
                    self.rng
                        .pick(&["\\n", "\\t", "\\x41", "\\u00e9", "\\777", "\\"])
                ),
                6 | 7 => self.param(depth - 1),
                8 => format!("$({})", self.command(depth - 1)),
                9 => format!("$(({}))", self.arith(3)),
                10 => format!("\"$({})\"", self.command(depth - 1)),
                _ => format!("`{}`", self.simple(0)),
            };
            out.push_str(&part);
        }
        out
    }

    fn words(&mut self, depth: usize, most: usize) -> String {
        (0..self.rng.below(most + 1))
            .map(|_| self.word(depth))
            .collect::<Vec<_>>()
            .join(" ")
    }

    fn simple(&mut self, depth: usize) -> String {
        let n = self.number();
        let pattern = self.rng.pick(PATTERNS).replace('\'', "");
        match self.rng.below(44) {
            0 => format!("echo {}", self.words(depth, 4)),
            1 => {
                let format = self.rng.pick(FORMATS);
                format!("printf '{}' {}", self.fill(format), self.words(depth, 3))
            }
            2 => format!("printf '%s\\n' {}", self.words(depth, 5)),
            3 => format!("head -n {n}"),
            4 => format!("head -c {n}"),
            5 => format!("tail -n {}{n}", self.rng.pick(&["", "+", "-"])),
            6 => format!("tail -c {n}"),
            7 => format!(
                "grep {} '{pattern}'",
                self.rng.pick(&[
                    "",
                    "-E",
                    "-o",
                    "-oE",
                    "-c",
                    "-v",
                    "-i",
                    "-w",
                    "-x",
                    "-F",
                    "-n",
                    "-m 1",
                    "-A 2 -B 2"
                ])
            ),
            8 => format!(
                "sed {} 's/{}/{}/{}'",
                self.rng.pick(&["", "-E", "-n"]),
                pattern.replace('/', ""),
                self.rng.pick(&["x", "&&", "\\1\\1", "", "\\n"]),
                self.rng.pick(&["", "g", "p", "2", "gi", &n])
            ),
            9 => format!(
                "sed -n '{}{}'",
                self.rng
                    .pick(&["1", "$", "2,4", "/a/", "/a/,/b/", "0~2", &n]),
                self.rng.pick(&["p", "d", "q", "!p", "="])
            ),
            10 => format!(
                "sort {}",
                self.rng.pick(&[
                    "",
                    "-n",
                    "-r",
                    "-u",
                    "-f",
                    "-V",
                    "-h",
                    "-k2",
                    "-k 2,3n",
                    "-t, -k1,1",
                    "-k0",
                    "-k 99999999999999999999"
                ])
            ),
            11 => format!("uniq {}", self.rng.pick(&["", "-c", "-d", "-u", "-i"])),
            12 => format!("wc {}", self.rng.pick(&["", "-l", "-w", "-c", "-m"])),
            13 => format!(
                "cut -d{} -f{}",
                self.rng.pick(&[",", "' '", "a", "é", "''"]),
                self.rng
                    .pick(&["1", "2-", "-3", "1,3", "0", &n, "1-99999999999999999999"])
            ),
            14 => format!("cut -c{n}-{}", self.number()),
            15 => format!(
                "tr {} '{}' '{}'",
                self.rng.pick(&["", "-d", "-s", "-c", "-cd", "-cs"]),
                self.rng.pick(&[
                    "a-z",
                    "0-9",
                    "[:upper:]",
                    "\\n",
                    "z-a",
                    "a-",
                    "\\0-\\377",
                    "é"
                ]),
                self.rng.pick(&["A-Z", "x", "", "\\n", "[:lower:]"])
            ),
            16 => format!(
                "jq {} '{}'",
                self.rng
                    .pick(&["", "-r", "-c", "-n", "-s", "-R", "-e", "-rn", "-Rs"]),
                {
                    let program = self.rng.pick(JQ);
                    self.fill(program)
                }
            ),
            17 => format!(
                "xargs {} echo",
                self.rng
                    .pick(&["", "-n 1", "-n 2", "-I@", "-n 0", &format!("-n {n}")])
            ),
            18 => format!(
                "date {}",
                self.rng.pick(&[
                    "",
                    "-u",
                    "+%s",
                    "+%Y-%m-%d",
                    "-d @0",
                    &format!("-d @{n}"),
                    &format!("-d '{n} days'"),
                    &format!("-d '2024-01-01 +{n} months'"),
                    "+%9999999Y"
                ])
            ),
            19 => format!("base64 {}", self.rng.pick(&["", "-d", "-w 0"])),
            20 => format!(
                "cat {}",
                self.rng
                    .pick(&["", "-n", "/tmp/f", "/tmp/f /tmp/g", "-", "/etc/passwd"])
            ),
            21 => format!(
                "tee {} /tmp/{}",
                self.rng.pick(&["", "-a"]),
                self.rng.pick(&["f", "g"])
            ),
            22 => format!(
                "test {} {} {}",
                self.word(depth),
                self.rng.pick(&["=", "!=", "-eq", "-lt", "-gt", "-a", "-o"]),
                self.word(depth)
            ),
            23 => format!(
                "[ {} {} ]",
                self.rng.pick(&["-n", "-z", "-f", "-e", "!", "("]),
                self.word(depth)
            ),
            24 => format!(
                "{}={}",
                self.rng.pick(&["a", "b", "x", "y", "n", "IFS"]),
                self.word(depth)
            ),
            25 => "x=$x$x; y=$x$x$x".to_string(),
            26 => format!(
                "read {} {}",
                self.rng.pick(&["", "-r", "-d ''", "-n 3"]),
                self.rng.pick(&["a", "a b", "x y n", ""])
            ),
            27 => format!(
                "cd {}",
                self.rng.pick(&["/tmp", "..", "/", "d", "$x", "/tmp/$x/$x"])
            ),
            28 => format!("ls {}", self.rng.pick(&["", "-l", "/tmp", "/tmp/*"])),
            29 => format!("rm {}", self.rng.pick(&["/tmp/f", "-rf /tmp", "*"])),
            30 => format!(
                "{} {}",
                self.rng.pick(&[
                    "export",
                    "local",
                    "unset",
                    "shift",
                    "return",
                    "exit",
                    "break",
                    "continue",
                    "set -e",
                    "set -u",
                    "set -o pipefail",
                    "which",
                    "unset",
                    "export",
                    "help"
                ]),
                self.rng.pick(&["", "a", "1", "x=1", &n])
            ),
            31 => format!("(( {} ))", self.arith(3)),
            32 => format!(
                "[[ {} {} {} ]]",
                self.word(depth),
                self.rng.pick(&["==", "!=", "=~", "<", ">", "-eq", "-lt"]),
                {
                    let glob = self.rng_glob();
                    self.rng.pick(&[&pattern, glob, "$x"])
                }
            ),
            33 => format!(
                "[[ {} {} ]]",
                self.rng
                    .pick(&["-n", "-z", "!", "( -n a ) &&", "a ||", "a |", "a ;", ""]),
                self.word(depth)
            ),
            34 => format!("f {}", self.words(depth, 2)),
            35 => format!("sleep {n}"),
            36 => format!("echo {}", "$x".repeat(1 + self.rng.below(400))),
            37 => format!(
                "mkdir -p /tmp/{}; for i in {{1..{}}}; do : > /tmp/$i; done",
                "d/".repeat(self.rng.below(600)),
                self.rng.below(100)
            ),
            38 => format!("echo {}", self.rng.pick(GLOBS)),
            39 => format!(
                "query --limit {n}; get x; search y; {} z",
                self.rng
                    .pick(&["awk", "python3", "curl", "eval", "source", "sh -c", "seq", "let"])
            ),
            _ => format!(
                "{} {}",
                self.rng.pick(&["echo", "true", "false", ":", "printf"]),
                self.words(depth, 3)
            ),
        }
    }

    fn rng_glob(&mut self) -> &'static str {
        self.rng.pick(GLOBS)
    }

    fn redirect(&mut self) -> String {
        match self.rng.below(12) {
            0 => " > /tmp/f".into(),
            1 => " >> /tmp/f".into(),
            2 => " < /tmp/f".into(),
            3 => " 2>&1".into(),
            4 => " 2>/dev/null".into(),
            5 => " >/dev/null".into(),
            6 => format!(" <<< {}", self.literal()),
            7 => format!(" <<EOF\n{} $x $(echo hi)\nEOF\n", self.literal()),
            8 => " < <(echo a; echo b)".into(),
            9 => " <<'E'\n$x\nE\n".into(),
            10 => " > /tmp/$x".into(),
            _ => " &> /tmp/g".into(),
        }
    }

    fn command(&mut self, depth: usize) -> String {
        if depth == 0 {
            return self.simple(0);
        }
        let d = depth - 1;
        let mut command = match self.rng.below(20) {
            0 => format!("{} | {}", self.command(d), self.simple(d)),
            1 => format!(
                "{} | {} | {}",
                self.simple(d),
                self.simple(d),
                self.simple(d)
            ),
            2 => format!("{} && {}", self.command(d), self.command(d)),
            3 => format!("{} || {}", self.command(d), self.command(d)),
            4 => format!("{}; {}", self.command(d), self.command(d)),
            5 => format!(
                "if {}; then {}; else {}; fi",
                self.simple(d),
                self.command(d),
                self.command(d)
            ),
            6 => format!(
                "for {} in {}; do {}; done",
                self.rng.pick(&["a", "x", "i"]),
                self.words(d, 4),
                self.command(d)
            ),
            7 => format!(
                "while {}; do {}; done",
                self.rng.pick(&[
                    "true",
                    "read a",
                    "read -r x y",
                    "[ $n -lt 5 ]",
                    "false",
                    ":"
                ]),
                self.command(d)
            ),
            8 => format!(
                "case {} in {}) {};; {}|{}) {};; *) :;; esac",
                self.word(d),
                self.rng.pick(GLOBS),
                self.command(d),
                self.rng.pick(GLOBS),
                self.rng.pick(GLOBS),
                self.command(d)
            ),
            9 => format!("( {} )", self.command(d)),
            10 => format!("{{ {}; }}", self.command(d)),
            11 => format!("f() {{ {}; }}; f {}", self.command(d), self.word(d)),
            12 => format!(
                "for ((i=0; i<{}; i++)); do {}; done",
                self.number(),
                self.command(d)
            ),
            13 => format!("! {}", self.command(d)),
            14 => format!("until {}; do {}; done", self.simple(d), self.command(d)),
            15 => format!("x={}; {}", self.word(d), self.command(d)),
            16 => format!(
                "x=$(printf '%0{}d' 0); {}",
                self.rng.pick(&["100", "5000", "100000", "4000000"]),
                self.command(d)
            ),
            17 => format!(
                "printf '%s\\n' {{1..{}}} | {}",
                1 + self.rng.below(9000),
                self.command(d)
            ),
            _ => self.simple(depth),
        };
        if self.rng.chance(20) {
            command.push_str(&self.redirect());
        }
        command
    }

    /// One construct nested very deep.
    fn deep(&mut self) -> String {
        let depth = match self.rng.below(5) {
            0 => MAX_DEPTH - 1 - self.rng.below(5),
            1 => MAX_DEPTH + self.rng.below(5),
            2 => 1 + self.rng.below(MAX_DEPTH),
            3 => 1_000 + self.rng.below(4_000),
            _ => 20_000,
        };
        let shapes: &[(&str, &str, &str, &str)] = &[
            ("echo ", "${a:-", "x", "}"),
            ("echo ", "\"${a:-", "x", "}\""),
            ("echo ", "${a#", "x", "}"),
            ("echo ", "${a/x/", "y", "}"),
            ("[[ ", "( ", "a", " )"),
            ("[[ ", "! ", "a", ""),
            ("test ", "! ", "1", ""),
            ("[ ", "\\( ", "1", " \\)"),
            ("echo $((", "(", "1", ")"),
            ("echo $((", "-", "1", ""),
            ("echo $((", "!", "1", ""),
            ("echo $((", "~", "1", ""),
            ("echo $((", "1?", "1", ":0"),
            ("echo $((", "a=", "1", ""),
            ("echo $((", "2**", "1", ""),
            ("echo ", "$(echo ", "x", ")"),
            ("echo ", "\"$(echo ", "x", ")\""),
            ("echo ", "$(( $(echo ", "1", ") ))"),
            ("echo ", "$(( ${a:-", "1", "} ))"),
            ("", "( ", "true", " )"),
            ("", "{ ", "true", "; }"),
            ("", "if true; then ", "true", "; fi"),
            ("", "while ", "false", "; do true; done"),
            ("", "for i in 1; do ", "true", "; done"),
            ("", "case x in x) ", "true", ";; esac"),
            ("", "f() ", "{ true; }", ""),
            ("", "! ", "true", ""),
            ("", "command ", "true", ""),
            ("echo x | ", "xargs ", "echo", ""),
            ("echo ", "{a,", "b", "}"),
            ("echo ", "`echo ", "x", "`"),
            ("jq -n '", "[", "1", "]"),
            ("jq -n '", "(", "1", ")"),
            ("jq -n '", "{a:", "1", "}"),
            ("jq -n '", "if 1 then ", "1", " else 1 end"),
            ("jq -n '", "try ", "1", ""),
            ("jq -n '", "1+", "1", ""),
            ("jq -n '", "[.[]|", "1", "]"),
            ("echo '", "[", "1", "]"),
            ("echo '", "{\"a\":", "1", "}"),
        ];
        let (before, open, middle, close) = shapes[self.rng.below(shapes.len())];
        let mut script = format!(
            "{before}{}{middle}{}",
            open.repeat(depth),
            close.repeat(depth)
        );
        match before {
            "[[ " => script.push_str(" ]]"),
            "[ " => script.push_str(" ]"),
            "echo $((" => script.push_str("))"),
            "jq -n '" => script.push('\''),
            "echo '" => script.push_str("' | jq -c . | wc -c"),
            _ => {}
        }
        script
    }

    /// A script with some of its characters dropped, doubled or swapped.
    fn mutated(&mut self, script: &str) -> String {
        let mut chars: Vec<char> = script.chars().collect();
        for _ in 0..1 + self.rng.below(4) {
            if chars.is_empty() {
                break;
            }
            let at = self.rng.below(chars.len());
            match self.rng.below(6) {
                0 => {
                    chars.remove(at);
                }
                1 => chars.insert(at, chars[at]),
                2 => {
                    let other = self.rng.below(chars.len());
                    chars.swap(at, other);
                }
                3 => {
                    let special = [
                        '(', ')', '{', '}', '[', ']', '$', '"', '\'', '`', '|', '&', ';', '<', '>',
                        '\\', '\n', '*', '?', '!', '#', '=', ' ', '\0', 'é',
                    ];
                    chars.insert(at, special[self.rng.below(special.len())]);
                }
                4 => chars.truncate(at),
                _ => {
                    let piece: Vec<char> = chars[at..(at + 8).min(chars.len())].to_vec();
                    for _ in 0..self.rng.below(200) {
                        chars.splice(at..at, piece.iter().copied());
                    }
                }
            }
        }
        chars.into_iter().collect()
    }

    /// Scripts whose weight is made while they run: a variable that holds
    /// one piece of text a million times, used where a pattern, a list, a
    /// number, a name or a row of file names is read. A reader that looks
    /// ahead from every piece reads the whole of it a million times; a
    /// command that reads a file per name reads it a hundred thousand times.
    fn grown(&mut self) -> String {
        let unit = self.rng.pick(&[
            "[",
            "[:",
            "[[:",
            "[a-",
            "[^]",
            "]",
            "{",
            "{1",
            "{1,",
            "}",
            "(",
            ")",
            "*",
            "?",
            "\\",
            "|",
            "a|",
            ".*",
            "(a*)*",
            "%",
            "%s",
            "%d",
            "\\n",
            "\\x",
            "\\u",
            "$",
            "'",
            "\"",
            ",",
            "-",
            "1,",
            "1-",
            "0",
            "1",
            "9",
            "+",
            "++",
            "!",
            "! ",
            "( ",
            "a ",
            "f ",
            "f\\n",
            "/tmp/f ",
            "-n ",
            "--arg a b ",
            "é",
            ":",
            "/",
            "../",
            "<",
            "=",
            "a=1 ",
            "x",
            " ",
        ]);
        let count = self
            .rng
            .pick(&["10", "300", "9000", "60000", "1000000", "4000000"]);
        // `sed` reads `\` and `&` in a replacement; `|` is the delimiter.
        let piece = unit.replace('&', "\\&").replace('|', "\\|");
        let setup = format!(
            "printf '%0500000d' 1 > f; x=$(printf '%0{count}d' 0); y=$(echo $x | sed 's|0|{piece}|g')"
        );
        let uses = [
            "echo a | grep \"$y\"",
            "echo a | grep -E \"$y\"",
            "echo $x | grep -oE \"$y\" | wc -l",
            "echo a | grep -F -e \"$y\" -e \"$y\"",
            "echo a | sed \"s/$y/b/\"",
            "echo a | sed -E \"/$y/d\"",
            "echo a | sed \"$y\"",
            "echo a | sed -n \"${y}p\"",
            "[[ a == $y ]]",
            "[[ $x == $y ]]",
            "[[ $y == $y ]]",
            "[[ a =~ $y ]]",
            "[[ $y ]]",
            "[ $y ]",
            "test $y",
            "case $x in $y) echo yes;; esac",
            "case $y in $y) echo yes;; esac",
            ": ${x#$y} ${x%%$y}",
            ": ${y##$y} ${y%$y}",
            ": ${x//$y/b}",
            ": ${y//$y/$y}",
            ": ${y/$y}",
            "echo a | jq -R \"test(\\\"$y\\\")\"",
            "echo $x | jq -R \"[match(\\\"$y\\\"; \\\"g\\\")] | length\"",
            "jq -n \"$y\"",
            "jq -n --arg a \"$y\" '$a | length'",
            "jq -n $y",
            "echo \"$y\" | jq .",
            "echo \"$y\" | jq -R 'split(\"\") | length'",
            "echo \"$y\" | jq -s --indent 7 .",
            "echo a | tr \"$y\" b",
            "echo a | tr -d \"$y\"",
            "echo a | cut -d \"$y\" -f 1",
            "echo $x | cut -c \"$y\"",
            "echo $x | cut -f \"$y\"",
            "printf \"$y\"",
            "printf \"$y\" $y",
            "printf '%s\\n' $y | wc -l",
            "date \"+$y\"",
            "date -d \"$y\"",
            "echo -e \"$y\" | wc -c",
            "echo a | xargs -I \"$y\" echo \"$y\"",
            "echo $y | xargs",
            "echo $y | xargs -n 1",
            "echo $y | xargs -n 1 echo | wc -l",
            "echo \"$y\" | xargs -I@ echo @ | wc -l",
            "echo \"$y\" | xargs -d a -n 2 true",
            "echo a | sort -t \"$y\" -k \"$y\"",
            "echo a | head -n \"$y\"",
            "base64 -d <<< \"$y\"",
            "echo a | read -d \"$y\" z",
            "IFS=\"$y\"; for w in $x$y; do :; done",
            "for w in $y; do :; done",
            ": $(($y))",
            ": $((y))",
            "set -- $y; echo $#; shift $#",
            "f() { echo $#; }; f $y",
            "echo > \"$y\"",
            "cd \"$y\"; pwd | wc -c",
            "$y",
            "export \"$y\"",
            "export $y",
            "local $y",
            "unset $y",
            "read $y <<< \"$y\"",
            ": ${y:1:1}${#y}${y^^}",
            "z=$y$y$y$y",
            "cat $y | wc -c",
            "cat -n $y | wc -c",
            "sort $y | wc -c",
            "sort -u $y $y | wc -c",
            "grep -c 1 $y | wc -c",
            "grep -l 1 $y $y | wc -c",
            "wc $y | wc -c",
            "wc -l $y $y | tail -1",
            "head -n 1 $y | wc -c",
            "tail -c 1 $y | wc -c",
            "cut -c 1 $y | wc -c",
            "uniq $y | wc -c",
            "base64 $y | wc -c",
            "sed -n 1p $y | wc -c",
            "sed -i s/0/1/ $y",
            "jq . $y | wc -c",
            "jq -R . $y | wc -c",
            "ls -l $y | wc -c",
            "ls $y $y | wc -c",
            "echo a | tee $y | wc -c",
            "cat f | tee -a $y | wc -c",
            ": > $y",
            "rm -f $y",
            "mkdir -p $y",
            "which $y",
            "which $y $y",
            "[ -s $y ]",
            "[[ -f $y ]]",
            "echo a > $y",
            "cat < $y",
            "echo $y*",
            "echo /tmp/$y*",
            "echo {$y}",
            "export $y",
            "unset $y",
            "xargs $y < f",
            "printf '%s' $y > g; cat g g g g | wc -c",
        ];
        let first = uses[self.rng.below(uses.len())];
        if self.rng.chance(30) {
            let second = uses[self.rng.below(uses.len())];
            return format!("{setup}; {first}; {second}");
        }
        format!("{setup}; {first}")
    }

    fn script(&mut self) -> String {
        match self.rng.below(20) {
            8..=10 => self.grown(),
            0 | 1 => self.deep(),
            2..=4 => {
                let script = self.command(3);
                self.mutated(&script)
            }
            5 => {
                let script = self.deep();
                self.mutated(&script)
            }
            6 => {
                // Big data through a few commands.
                let stages = (0..1 + self.rng.below(4))
                    .map(|_| self.simple(1))
                    .collect::<Vec<_>>()
                    .join(" | ");
                format!(
                    "x=$(printf '%0{}d' 0); {} | {stages}",
                    self.rng.pick(&["1000", "100000", "4000000"]),
                    self.rng.pick(&[
                        "echo $x",
                        "echo $x | tr 0 '\\n'",
                        "printf '%s\\n' {1..9999}",
                        "printf '%s,%s\\n' {1..3000}{a,b}",
                        "echo \"[$x]\" | sed 's/0/1,/g'"
                    ])
                )
            }
            7 => (0..2 + self.rng.below(6))
                .map(|_| self.command(1))
                .collect::<Vec<_>>()
                .join("\n"),
            _ => {
                let depth = 1 + self.rng.below(3);
                self.command(depth)
            }
        }
    }
}

struct Outcome {
    result: ShellResult,
    took: Duration,
    peak: usize,
}

fn run(script: &str, stdin: &str, last: &std::path::Path) -> Outcome {
    // Written first: if the process dies, this is the script that did it.
    let _ = std::fs::write(last, script);
    let before = LIVE.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    let started = Instant::now();
    let result = on_stack(|| {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime")
            .block_on(async {
                let mut shell = Shell::new(NoHost, limits());
                // What a script may find in its scratch space.
                let _ = shell.files().write("/tmp/f", "b 2\na 1\nc 3\n", false);
                shell.run_with_stdin(script, stdin.into()).await
            })
    });
    let took = started.elapsed();
    let peak = PEAK.load(Ordering::Relaxed).saturating_sub(before);
    let result = result.unwrap_or_else(|why| {
        panic!("the shell panicked ({why}) on:\n{}", shown(script));
    });
    Outcome { result, took, peak }
}

/// Scripts that once got past the limits, as an attacker would write them.
/// The unit tests in `shell/hardening.rs` check what each one says; here
/// the allocator checks what each one holds.
fn known_attacks() -> Vec<String> {
    let big = "x=$(printf '%04000000d' 0)";
    let half = "x=$(printf '%02000000d' 0)";
    let often = "f ".repeat(30_000);
    let mut scripts = Vec::new();
    // One file, named as often as a script has room for.
    for command in [
        "sort",
        "sort -u",
        "grep -c 1",
        "cut -c 1",
        "head -n 1",
        "tail -n 1",
        "base64",
        "sed -n 1p",
        "jq .",
        "jq -R .",
        "cat",
        "wc",
        "ls -l",
        "uniq",
    ] {
        scripts.push(format!(
            "printf '%0500000d' 1 > f; {command} {often} | wc -c"
        ));
    }
    scripts.push(format!(
        "printf '%0500000d' 1 > f; jq -n {} '$a | length'",
        "--rawfile a f ".repeat(4_000)
    ));
    scripts.push(format!(
        "printf '%0500000d' 1 > f; jq -n {} '$a | length'",
        "--slurpfile a f ".repeat(4_000)
    ));
    // A match, or a piece, for every character.
    for program in [
        "[match(\"0\"; \"g\")] | length",
        "[match(\"\"; \"g\")] | length",
        "[scan(\"0\")] | length",
        "split(\"0\"; \"g\") | length",
        "[splits(\"0\")] | length",
        "gsub(\"0\"; \"00000\") | length",
        "[capture(\"(?<a>0)\"; \"g\")] | length",
        "split(\"\") | length",
        "explode | length",
        "[.[range(length)]] | length",
        "ascii_downcase | @base64 | @base64d | length",
        "tojson | tojson | tojson | tojson | length",
        "[limit(100; repeat(.))] | length",
        ". / \"0\" | length",
        "indices(\"0\") | length",
        "\"1\\(.)\" | tonumber",
        "\"1\\(.)\" | fromjson",
        "\"[1\\(.[:900000])]\" | fromjson",
        "[., ., ., .] | \"\\(.)\\(.)\\(.)\\(.)\\(.)\\(.)\\(.)\\(.)\" | length",
        "@html \"\\(.)\\(.)\\(.)\\(.)\\(.)\\(.)\" | length",
        "[., .] | tojson | [., .] | tojson | [., .] | tojson | length",
        "ltrimstr(\"x\") | ascii | length",
    ] {
        scripts.push(format!("{big}; echo $x | jq -R '{program}'"));
    }
    // Whole numbers are exact, however large.
    for program in [
        "reduce range(40) as $i (3; . * .)",
        "reduce range(100000) as $i (1; . * 1000000007) | tostring | length",
        "[limit(100000; repeat(99999999999999999999999))] | add",
        "reduce range(64) as $i (\"x\"; . + .) | length",
        "reduce range(64) as $i ([1]; . + .) | length",
        "reduce range(64) as $i ({a: 1}; {a: ., b: .}) | tojson | length",
        "[range(1000000000)] | length",
        "\"x\" * 1000000000 | length",
        "[recurse(. + 1)] | length",
        "def f: f; f",
        "def f: [f]; f",
        "last(range(1000000000))",
        // Thousands of values that are each within the limit.
        "[range(3000) | \"x\" * 1000000] | length",
        "[range(3000)] | sort_by(\"x\" * 1000000) | length",
        "[range(3000)] | group_by(\"x\" * 1000000) | length",
        "[range(3000)] | unique_by(\"\\(.)\" + \"x\" * 1000000) | length",
        "[range(3000)] | .[] |= (\"x\" * 1000000) | length",
        "[range(3000)] | .[] += (\"x\" * 1000000) | length",
        "[range(3000)] | map_values(\"x\" * 1000000) | length",
        "[range(3000)] | with_entries(.value = \"x\" * 1000000) | length",
        "[range(100000)] as $a | reduce range(3000) as $i ({}; .[\"\\($i)\"] = ($a | tojson)) | length",
        "[range(100000)] as $a | [range(3000) | ($a | tojson)] | length",
        "reduce range(12000) as $i (1; [.]) | [paths] | length",
        "[limit(3000; repeat(\"x\" * 1000000))] | length",
        "[foreach range(20000) as $i ([]; . + [$i])] | length",
        "[\"x\" * 4000000 | (., ., ., ., ., ., ., .) | ascii_downcase | (., ., ., ., ., ., ., .) | ascii_upcase] | length",
        "try ([range(3000) | \"x\" * 1000000] | length) catch ([range(3000) | \"y\" * 1000000] | length)",
    ] {
        scripts.push(format!("jq -n '{program}'"));
    }
    scripts.push(format!("{big}; echo 1$x | jq ."));
    scripts.push(format!(
        "{big}; echo $x | jq -R '\"{}\" | length'",
        "\\(.)".repeat(2_000)
    ));
    // A million numbers 250 levels deep, each indented 250 times.
    for option in ["--indent 7", "--tab", "", "-c", "-S"] {
        scripts.push(format!(
            "x=$(printf '%0900000d' 0 | sed 's/0/1,/g'); echo '{}'\"$x\"'1{}' | jq {option} . | wc -c",
            "[".repeat(250),
            "]".repeat(250)
        ));
    }
    // Millions of items, lines and fields.
    for script in [
        "echo $x | sed 's/0/a /g' | xargs -n 1 echo | wc -l",
        "echo $x | sed 's/0/a /g' | xargs echo | wc -c",
        "echo $x | tr 0 '\\n' | sed 's/^/a/' | xargs -I@ echo @ | wc -l",
        "echo $x | sed 's/00/a0/g' | xargs -d 0 echo | wc -c",
        "for w in $(echo $x | sed 's/0/a /g'); do :; done",
        "echo $x$x | tr 0 '\\n' | sort | uniq -c | wc -l",
        "echo $x$x | tr 0 '\\n' | sort -u -r | wc -l",
        "echo $x$x | tr 0 '\\n' | uniq -c | wc -l",
        "echo $x$x | tr 0 '\\n' | grep -c ''",
        "echo $x$x | tr 0 '\\n' | grep -n '' | wc -l",
        "echo $x$x | tr 0 '\\n' | sed -n '$p' | wc -l",
        "echo $x$x | tr 0 '\\n' | cut -c 1 | wc -l",
        "echo $x$x | tr 0 '\\n' | head -n -1 | tail -n +2 | wc -l",
        "echo $x$x | tr 0 '\\n' | cat -n | wc -l",
        "echo $x$x | tr 0 '\\n' | while read -r line; do :; done",
        "echo $x$x | tr 0 '\\n' | jq -R . | wc -l",
        "echo $x$x | tr 0 '\\n' | jq -R -s 'split(\"\\n\") | length'",
        "echo $x$x | sed 's/0/1 /g' | jq -s 'length'",
        "echo $x$x | sed 's/0/1 /g' | wc -w",
        "IFS=0; set -- $x$x; echo $#",
        "y=$x$x; while true; do y=$y$y; done",
        "echo $x$x > a; cat a a > b; cat b b > c; cat c c > d; cat d d > e; wc -c e",
        "i=0; while true; do echo $x$x > f$i; i=$((i+1)); done",
        "while true; do echo $x$x; done",
        "f() { local a=$x$x; f; }; f",
        "echo $x$x | base64 | base64 | base64 | wc -c",
    ] {
        scripts.push(format!("{half}; {script}"));
    }
    scripts
}

/// What every script has to keep to, whoever wrote it.
fn check(outcome: &Outcome, limits: &Limits, context: &dyn Fn() -> String) {
    let Outcome { result, took, peak } = outcome;
    assert!(
        *took < Duration::from_millis(limits.max_millis.unsigned_abs()) + tolerance(),
        "took {took:?}, {}",
        context()
    );
    assert!(
        *peak <= MAX_PEAK_BYTES,
        "held {} MiB at its peak, {}",
        peak >> 20,
        context()
    );
    assert!(
        result.output.len() <= limits.max_output_bytes + 200,
        "returned {} bytes, {}",
        result.output.len(),
        context()
    );
    assert!(
        result.stdout.len() + result.stderr.len() <= limits.max_buffer_bytes + 200,
        "printed {} bytes, {}",
        result.stdout.len() + result.stderr.len(),
        context()
    );
    assert!(
        !result.stderr.contains("stopped unexpectedly"),
        "{}",
        context()
    );
}

fn shown(script: &str) -> String {
    let mut text: String = script.chars().take(1500).collect();
    if text.len() < script.len() {
        text.push_str(&format!("... ({} bytes)", script.len()));
    }
    text
}

#[test]
fn generated_scripts_stay_within_the_limits() {
    let seed: u64 = std::env::var("SHELL_PROPERTY_SEED")
        .ok()
        .and_then(|seed| seed.parse().ok())
        .unwrap_or(20_261_208);
    let cases: usize = std::env::var("SHELL_PROPERTY_CASES")
        .ok()
        .and_then(|cases| cases.parse().ok())
        .unwrap_or(1_500);
    // A normal run is cut off here; a longer one says how many it wants.
    let most = Duration::from_secs(if std::env::var("SHELL_PROPERTY_CASES").is_ok() {
        86_400
    } else {
        90
    });
    let last = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join("shell_property_last.sh");
    let limits = limits();
    // One script from a file, to look at a failure by itself.
    if let Ok(path) = std::env::var("SHELL_PROPERTY_SCRIPT") {
        let script = std::fs::read_to_string(&path).expect("the script file");
        let Outcome { result, took, peak } = run(&script, "", &last);
        println!(
            "exit {} in {took:?}, peak {} MiB\n{}",
            result.exit_code,
            peak >> 20,
            shown(&result.output)
        );
        return;
    }
    // The scripts that are known to hurt come first, every run.
    let mut heaviest = (0usize, 0usize);
    for (index, script) in known_attacks().iter().enumerate() {
        let outcome = run(script, "", &last);
        if outcome.peak > heaviest.0 {
            heaviest = (outcome.peak, index);
        }
        check(&outcome, &limits, &|| {
            format!("known attack {index}:\n{}", shown(script))
        });
    }
    println!(
        "shell property: the known attacks hold {} MiB at most (number {})",
        heaviest.0 >> 20,
        heaviest.1
    );
    let mut gen = Gen { rng: Rng(seed) };
    let started = Instant::now();
    let (mut slowest, mut largest, mut ran, mut late, mut failed) =
        (Duration::ZERO, 0usize, 0usize, 0usize, 0usize);
    for case in 0..cases {
        if started.elapsed() > most {
            break;
        }
        let script = gen.script();
        let outcome = run(&script, "one\ntwo 2\n", &last);
        ran += 1;
        slowest = slowest.max(outcome.took);
        largest = largest.max(outcome.peak);
        late += usize::from(outcome.result.exit_code == 124);
        failed += usize::from(outcome.result.exit_code != 0);
        check(&outcome, &limits, &|| {
            format!("seed {seed}, case {case}:\n{}", shown(&script))
        });
    }
    println!(
        "shell property: {ran} scripts in {:?} (seed {seed}); {failed} ended with an error, {late} at a limit; slowest {slowest:?}, largest peak {} MiB",
        started.elapsed(),
        largest >> 20
    );
}
