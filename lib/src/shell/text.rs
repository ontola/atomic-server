//! The text commands: what coreutils gives a bash user, for a shell with no
//! operating system. Each reads its input from stdin or from scratch files and
//! writes text. Options follow GNU where models use them; an option that is
//! not known is an error, never ignored.

use regex::{Regex, RegexBuilder};

use super::{Files, Output, Stdin};

/// What a text command works with.
pub struct Ctx<'a> {
    pub stdin: &'a mut Stdin,
    pub files: &'a mut Files,
    pub out: &'a mut Output,
    /// Milliseconds since 1970, for `date`.
    pub now_ms: i64,
}

type Run = fn(&mut Ctx, &[String]) -> i32;

/// Name, usage (for `--help` and `help`), implementation.
const COMMANDS: &[(&str, &str, Run)] = &[
    ("base64", "base64 [-d] [FILE]            encode or decode base64", base64),
    ("basename", "basename PATH [SUFFIX]        the last part of a path", basename),
    ("cat", "cat [-n] [FILE...]            print files or stdin", cat),
    ("cut", "cut -d DELIM -f LIST | -c LIST [FILE...]   fields or characters of each line (LIST: 1,3-5,7-)", cut),
    ("date", "date [-u] [-d WHEN] [+FORMAT] the time; WHEN is a date, @seconds or like '2026-01-31 +7 days'", date),
    ("dirname", "dirname PATH                  a path without its last part", dirname),
    ("echo", "echo [-n] [-e] [TEXT...]      print the arguments", echo),
    ("false", "false                         fail", |_, _| 1),
    ("grep", "grep [-ivcnoqwxEFP] [-m N] [-A N] [-B N] [-e] PATTERN [FILE...]   lines that match", grep),
    ("head", "head [-n N | -N | -c N] [FILE...]   the first lines (default 10); -n -N: all but the last N", head),
    ("ls", "ls [-l] [PATH...]             scratch files (with a subject or no argument: the resources in a drive or folder)", ls),
    ("mkdir", "mkdir [-p] DIR...             accepted; the scratch space has no real directories", |_, _| 0),
    ("nl", "nl [FILE]                     number the lines", nl),
    ("paste", "paste -s [-d DELIM] [FILE...] join all lines into one", paste),
    ("printf", "printf FORMAT [ARG...]        formatted text: %s %d %i %f %x %o %c %b %%, with width and precision", printf),
    ("rev", "rev [FILE...]                 reverse each line", rev),
    ("rm", "rm [-rf] FILE...              remove scratch files", rm),
    ("sed", "sed [-n] [-E] [-i] [-e] SCRIPT [FILE...]   s/re/text/[gip], d, p, q with line, $ and /re/ addresses", sed),
    ("seq", "seq [FIRST [STEP]] LAST       numbers, one per line", seq),
    ("sha256sum", "sha256sum [FILE...]           SHA-256 of the input, in hex", sha256sum),
    ("sleep", "sleep N                       returns at once: there is nothing to wait for", |_, _| 0),
    ("sort", "sort [-nrufh] [-t SEP] [-k N[,M]] [FILE...]   sort lines", sort),
    ("tac", "tac [FILE...]                 lines in reverse order", tac),
    ("tail", "tail [-n N | -N | -n +N | -c N] [FILE...]   the last lines (default 10); +N: from line N", tail),
    ("tee", "tee [-a] FILE...              copy stdin to stdout and to files", tee),
    ("test", "test EXPR, [ EXPR ]           -z -n = != -eq -ne -lt -le -gt -ge -e -f -s -d ! -a -o", test),
    ("touch", "touch FILE...                 create empty scratch files", touch),
    ("tr", "tr [-d] [-s] [-c] SET1 [SET2] translate or delete characters (a-z, [:upper:], \\n)", tr),
    ("true", "true                          succeed", |_, _| 0),
    ("uniq", "uniq [-c] [-d] [-u] [-i] [FILE]   collapse repeated neighbouring lines", uniq),
    ("wc", "wc [-l] [-w] [-c] [-m] [FILE...]   count lines, words, bytes, characters", wc),
];

/// The usage line of a text command.
pub fn usage(name: &str) -> Option<&'static str> {
    COMMANDS
        .iter()
        .find(|(n, ..)| *n == name)
        .map(|(_, usage, _)| *usage)
}

/// All text commands with their usage.
pub fn all() -> impl Iterator<Item = (&'static str, &'static str)> {
    COMMANDS.iter().map(|(name, usage, _)| (*name, *usage))
}

pub fn has(name: &str) -> bool {
    name == "[" || COMMANDS.iter().any(|(n, ..)| *n == name)
}

/// Runs a text command. `None` when `name` is not one.
pub fn run(name: &str, args: &[String], ctx: &mut Ctx) -> Option<i32> {
    if name == "[" {
        return Some(match args.last().map(String::as_str) {
            Some("]") => test(ctx, &args[..args.len() - 1]),
            _ => {
                ctx.out.err_line("[: missing `]`");
                2
            }
        });
    }
    let (_, usage, command) = COMMANDS.iter().find(|(n, ..)| *n == name)?;
    if args.iter().any(|a| a == "--help") && name != "echo" && name != "printf" && name != "test" {
        ctx.out.line(usage);
        return Some(0);
    }
    Some(command(ctx, args))
}

fn fail(ctx: &mut Ctx, command: &str, message: &str) -> i32 {
    ctx.out.err_line(&format!("{command}: {message}"));
    2
}

/// The text of the named files, or stdin when there are none (or `-`).
fn input(ctx: &mut Ctx, command: &str, files: &[String]) -> Result<String, i32> {
    if files.is_empty() {
        return Ok(ctx.stdin.read_all());
    }
    let mut text = String::new();
    for file in files {
        if file == "-" {
            text.push_str(&ctx.stdin.read_all());
            continue;
        }
        match ctx.files.read(file) {
            Ok(content) => text.push_str(&content),
            Err(e) => {
                ctx.out.err_line(&format!("{command}: {e}"));
                return Err(1);
            }
        }
    }
    Ok(text)
}

/// Lines without their newline; a final newline does not make an empty line.
fn lines(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    lines
}

/// Parsed options (flag and its value) and the remaining arguments.
type Parsed = (Vec<(char, Option<String>)>, Vec<String>);

/// Short options split into single flags (`-iE` is `-i -E`); `with_value`
/// lists the letters that take a value (`-n5`, `-n 5`). Returns the flags
/// with their values and the remaining arguments.
fn options(args: &[String], with_value: &str) -> Result<Parsed, String> {
    let mut flags = Vec::new();
    let mut rest = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "--" {
            rest.extend(args[i + 1..].iter().cloned());
            break;
        }
        if arg.len() < 2 || !arg.starts_with('-') || arg.starts_with("--") {
            rest.push(arg.clone());
            i += 1;
            continue;
        }
        let chars: Vec<char> = arg[1..].chars().collect();
        let mut j = 0;
        while j < chars.len() {
            let c = chars[j];
            if with_value.contains(c) {
                let value: String = chars[j + 1..].iter().collect();
                if !value.is_empty() {
                    flags.push((c, Some(value)));
                } else {
                    i += 1;
                    match args.get(i) {
                        Some(v) => flags.push((c, Some(v.clone()))),
                        None => return Err(format!("option -{c} needs a value")),
                    }
                }
                break;
            }
            flags.push((c, None));
            j += 1;
        }
        i += 1;
    }
    Ok((flags, rest))
}

fn number(value: &Option<String>, flag: char) -> Result<usize, String> {
    value
        .as_deref()
        .and_then(|v| v.trim().parse().ok())
        .ok_or_else(|| format!("option -{flag} needs a number"))
}

fn echo(ctx: &mut Ctx, args: &[String]) -> i32 {
    let mut newline = true;
    let mut escapes = false;
    let mut start = 0;
    for arg in args {
        match arg.as_str() {
            "-n" => newline = false,
            "-e" => escapes = true,
            "-E" => escapes = false,
            "-ne" | "-en" => {
                newline = false;
                escapes = true;
            }
            _ => break,
        }
        start += 1;
    }
    let mut text = args[start..].join(" ");
    if escapes {
        text = super::parse::unescape(&text);
    }
    ctx.out.out(&text);
    if newline {
        ctx.out.out("\n");
    }
    0
}

fn printf(ctx: &mut Ctx, args: &[String]) -> i32 {
    let Some(format) = args.first() else {
        return fail(ctx, "printf", "usage: printf FORMAT [ARG...]");
    };
    let mut rest = &args[1..];
    loop {
        let before = rest.len();
        let (text, status) = format_once(format, &mut rest);
        ctx.out.out(&text);
        if let Some(message) = status {
            ctx.out.err_line(&format!("printf: {message}"));
            return 1;
        }
        // The format is used again while arguments are left.
        if rest.is_empty() || rest.len() == before || ctx.out.overflowed() {
            break;
        }
    }
    0
}

fn format_once(format: &str, args: &mut &[String]) -> (String, Option<String>) {
    let mut out = String::new();
    let mut error = None;
    let chars: Vec<char> = format.chars().collect();
    let mut i = 0;
    let next = |args: &mut &[String]| -> String {
        match args.split_first() {
            Some((first, rest)) => {
                *args = rest;
                first.clone()
            }
            None => String::new(),
        }
    };
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            let mut escape = String::from('\\');
            i += 1;
            if let Some(n) = chars.get(i) {
                escape.push(*n);
                // Octal and hex digits belong to the escape.
                let more = match n {
                    '0' => 3,
                    'x' => 2,
                    'u' => 4,
                    _ => 0,
                };
                for _ in 0..more {
                    match chars.get(i + 1) {
                        Some(d) if d.is_ascii_hexdigit() => {
                            escape.push(*d);
                            i += 1;
                        }
                        _ => break,
                    }
                }
                i += 1;
            }
            out.push_str(&super::parse::unescape(&escape));
            continue;
        }
        if c != '%' {
            out.push(c);
            i += 1;
            continue;
        }
        i += 1;
        if chars.get(i) == Some(&'%') {
            out.push('%');
            i += 1;
            continue;
        }
        let mut left = false;
        let mut zero = false;
        let mut plus = false;
        while let Some(flag) = chars.get(i) {
            match flag {
                '-' => left = true,
                '0' => zero = true,
                '+' => plus = true,
                ' ' | '#' => {}
                _ => break,
            }
            i += 1;
        }
        let mut width = String::new();
        while chars.get(i).is_some_and(|c| c.is_ascii_digit()) {
            width.push(chars[i]);
            i += 1;
        }
        if chars.get(i) == Some(&'*') {
            width = next(args);
            i += 1;
        }
        let mut precision = None;
        if chars.get(i) == Some(&'.') {
            i += 1;
            let mut digits = String::new();
            while chars.get(i).is_some_and(|c| c.is_ascii_digit()) {
                digits.push(chars[i]);
                i += 1;
            }
            precision = Some(digits.parse::<usize>().unwrap_or(0));
        }
        let width: usize = width.parse().unwrap_or(0);
        let Some(conv) = chars.get(i).copied() else {
            out.push('%');
            break;
        };
        i += 1;
        let body = match conv {
            's' | 'b' | 'q' => {
                let mut text = next(args);
                if conv == 'b' {
                    text = super::parse::unescape(&text);
                }
                match precision {
                    Some(p) => text.chars().take(p).collect(),
                    None => text,
                }
            }
            'c' => next(args).chars().take(1).collect(),
            'd' | 'i' | 'u' | 'x' | 'X' | 'o' => {
                let raw = next(args);
                let trimmed = raw.trim();
                let n: i64 = if trimmed.is_empty() {
                    0
                } else {
                    match trimmed
                        .parse::<i64>()
                        .or_else(|_| trimmed.parse::<f64>().map(|f| f as i64))
                    {
                        Ok(n) => n,
                        Err(_) => {
                            error = Some(format!("'{raw}': not a number"));
                            0
                        }
                    }
                };
                match conv {
                    'x' => format!("{n:x}"),
                    'X' => format!("{n:X}"),
                    'o' => format!("{n:o}"),
                    _ if plus && n >= 0 => format!("+{n}"),
                    _ => n.to_string(),
                }
            }
            'f' | 'F' | 'e' | 'g' | 'G' => {
                let raw = next(args);
                let trimmed = raw.trim();
                let n: f64 = if trimmed.is_empty() {
                    0.0
                } else {
                    trimmed.parse().unwrap_or_else(|_| {
                        error = Some(format!("'{raw}': not a number"));
                        0.0
                    })
                };
                match conv {
                    'e' => format!("{:.*e}", precision.unwrap_or(6), n),
                    'g' | 'G' => match precision {
                        Some(p) => format!("{:.*}", p, n)
                            .trim_end_matches('0')
                            .trim_end_matches('.')
                            .to_string(),
                        None => n.to_string(),
                    },
                    _ => format!("{:.*}", precision.unwrap_or(6), n),
                }
            }
            other => {
                error = Some(format!("%{other}: invalid conversion"));
                String::new()
            }
        };
        let len = body.chars().count();
        if len >= width {
            out.push_str(&body);
        } else if left {
            out.push_str(&body);
            out.push_str(&" ".repeat(width - len));
        } else if zero && !matches!(conv, 's' | 'b' | 'c') {
            let (sign, digits) = match body.strip_prefix('-') {
                Some(d) => ("-", d),
                None => ("", body.as_str()),
            };
            out.push_str(sign);
            out.push_str(&"0".repeat(width - len));
            out.push_str(digits);
        } else {
            out.push_str(&" ".repeat(width - len));
            out.push_str(&body);
        }
    }
    (out, error)
}

fn cat(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, files) = match options(args, "") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "cat", &e),
    };
    let mut numbered = false;
    for (flag, _) in &flags {
        match flag {
            'n' => numbered = true,
            'A' | 'v' | 'e' | 't' | 's' | 'u' => {}
            other => return fail(ctx, "cat", &format!("unknown option -{other}")),
        }
    }
    let mut status = 0;
    let targets = if files.is_empty() {
        vec!["-".to_string()]
    } else {
        files
    };
    let mut n = 0;
    for file in &targets {
        let text = if file == "-" {
            ctx.stdin.read_all()
        } else {
            match ctx.files.read(file) {
                Ok(text) => text,
                Err(e) => {
                    ctx.out.err_line(&format!("cat: {e}"));
                    status = 1;
                    continue;
                }
            }
        };
        if numbered {
            for line in lines(&text) {
                n += 1;
                ctx.out.line(&format!("{n:>6}\t{line}"));
            }
        } else {
            ctx.out.out(&text);
        }
    }
    status
}

fn head(ctx: &mut Ctx, args: &[String]) -> i32 {
    head_tail(ctx, args, true)
}

fn tail(ctx: &mut Ctx, args: &[String]) -> i32 {
    head_tail(ctx, args, false)
}

fn head_tail(ctx: &mut Ctx, args: &[String], is_head: bool) -> i32 {
    let name = if is_head { "head" } else { "tail" };
    let mut count = "10".to_string();
    let mut bytes = false;
    let mut files = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        let take_value = |i: &mut usize| -> Option<String> {
            *i += 1;
            args.get(*i).cloned()
        };
        if arg == "-n" || arg == "--lines" || arg == "-c" || arg == "--bytes" {
            bytes = arg == "-c" || arg == "--bytes";
            match take_value(&mut i) {
                Some(v) => count = v,
                None => return fail(ctx, name, &format!("option {arg} needs a number")),
            }
        } else if let Some(v) = arg.strip_prefix("--lines=") {
            count = v.to_string();
        } else if let Some(v) = arg.strip_prefix("-n").filter(|v| !v.is_empty()) {
            count = v.to_string();
        } else if let Some(v) = arg.strip_prefix("-c").filter(|v| !v.is_empty()) {
            bytes = true;
            count = v.to_string();
        } else if arg == "-q" || arg == "-f" || arg == "-F" {
        } else if arg.len() > 1
            && arg[1..].chars().all(|c| c.is_ascii_digit())
            && arg.starts_with('-')
        {
            count = arg[1..].to_string();
        } else if arg.len() > 1
            && arg.starts_with('+')
            && !is_head
            && arg[1..].chars().all(|c| c.is_ascii_digit())
        {
            count = arg.to_string();
        } else if arg.starts_with('-') && arg.len() > 1 {
            return fail(ctx, name, &format!("unknown option {arg}"));
        } else {
            files.push(args[i].clone());
        }
        i += 1;
    }
    let (sign, digits) = match count.chars().next() {
        Some(c @ ('+' | '-')) => (Some(c), &count[1..]),
        _ => (None, count.as_str()),
    };
    let Ok(n) = digits.parse::<usize>() else {
        return fail(ctx, name, &format!("'{count}' is not a number"));
    };
    let text = match input(ctx, name, &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    if bytes {
        let chars: Vec<char> = text.chars().collect();
        let picked: String = if is_head {
            chars.iter().take(n).collect()
        } else {
            chars[chars.len().saturating_sub(n)..].iter().collect()
        };
        ctx.out.out(&picked);
        return 0;
    }
    let all = lines(&text);
    let picked: &[&str] = match (is_head, sign) {
        (true, Some('-')) => &all[..all.len().saturating_sub(n)],
        (true, _) => &all[..n.min(all.len())],
        (false, Some('+')) => &all[n.saturating_sub(1).min(all.len())..],
        (false, _) => &all[all.len().saturating_sub(n)..],
    };
    for line in picked {
        ctx.out.line(line);
    }
    0
}

fn wc(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, files) = match options(args, "") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "wc", &e),
    };
    let mut show = Vec::new();
    for (flag, _) in &flags {
        match flag {
            'l' | 'w' | 'c' | 'm' => show.push(*flag),
            other => return fail(ctx, "wc", &format!("unknown option -{other}")),
        }
    }
    if show.is_empty() {
        show = vec!['l', 'w', 'c'];
    }
    let count = |text: &str| -> Vec<usize> {
        ['l', 'w', 'c', 'm']
            .iter()
            .filter(|f| show.contains(f))
            .map(|f| match f {
                'l' => text.matches('\n').count(),
                'w' => text.split_whitespace().count(),
                'c' => text.len(),
                _ => text.chars().count(),
            })
            .collect()
    };
    let render = |counts: &[usize], label: Option<&str>| -> String {
        let mut line = if counts.len() == 1 {
            counts[0].to_string()
        } else {
            counts
                .iter()
                .map(|c| format!("{c:>7}"))
                .collect::<Vec<_>>()
                .join(" ")
        };
        if let Some(label) = label {
            line.push(' ');
            line.push_str(label);
        }
        line
    };
    if files.is_empty() {
        let text = ctx.stdin.read_all();
        ctx.out.line(&render(&count(&text), None));
        return 0;
    }
    let mut status = 0;
    let mut totals = vec![0usize; count("").len()];
    for file in &files {
        match ctx.files.read(file) {
            Ok(text) => {
                let counts = count(&text);
                for (total, c) in totals.iter_mut().zip(&counts) {
                    *total += c;
                }
                ctx.out.line(&render(&counts, Some(file)));
            }
            Err(e) => {
                ctx.out.err_line(&format!("wc: {e}"));
                status = 1;
            }
        }
    }
    if files.len() > 1 {
        ctx.out.line(&render(&totals, Some("total")));
    }
    status
}

/// A grep or sed pattern as a `regex` pattern. Basic syntax (the default of
/// both) has `\(`, `\|`, `\+` as operators and the bare characters as text.
pub fn to_regex(pattern: &str, extended: bool) -> String {
    let chars: Vec<char> = pattern.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            '[' => {
                // A bracket expression is copied; a bare `[` inside one is escaped.
                let mut j = i + 1;
                if chars.get(j) == Some(&'^') {
                    j += 1;
                }
                if chars.get(j) == Some(&']') {
                    j += 1;
                }
                while j < chars.len() && chars[j] != ']' {
                    if chars[j] == '[' && chars.get(j + 1) == Some(&':') {
                        j = (j + 2..chars.len())
                            .find(|&k| chars[k] == ']')
                            .unwrap_or(chars.len());
                    }
                    j += 1;
                }
                if j >= chars.len() {
                    // It never closes: a literal `[`.
                    out.push_str("\\[");
                    i += 1;
                    continue;
                }
                let mut k = i + 1;
                out.push('[');
                if chars[k] == '^' {
                    out.push('^');
                    k += 1;
                }
                if chars[k] == ']' && k < j {
                    out.push_str("\\]");
                    k += 1;
                }
                while k < j {
                    match chars[k] {
                        '[' if chars.get(k + 1) == Some(&':') => {
                            let end = (k + 2..=j).find(|&e| chars[e] == ']').unwrap_or(j);
                            out.extend(&chars[k..=end]);
                            k = end;
                        }
                        '[' => out.push_str("\\["),
                        '\\' => out.push_str("\\\\"),
                        '&' | '~' => {
                            out.push('\\');
                            out.push(chars[k]);
                        }
                        other => out.push(other),
                    }
                    k += 1;
                }
                out.push(']');
                i = j + 1;
                continue;
            }
            '\\' => {
                i += 1;
                match chars.get(i) {
                    Some(n @ ('(' | ')' | '|' | '{' | '}' | '+' | '?')) if !extended => {
                        out.push(*n)
                    }
                    Some('<') | Some('>') => out.push_str("\\b"),
                    Some(n) => {
                        out.push('\\');
                        out.push(*n);
                    }
                    None => out.push_str("\\\\"),
                }
            }
            '(' | ')' | '|' | '{' | '}' | '+' | '?' if !extended => {
                out.push('\\');
                out.push(c);
            }
            // A `{` that is not a repetition count is text in grep -E too.
            '{' if extended => {
                let rest: String = chars[i + 1..].iter().take_while(|c| **c != '}').collect();
                let is_count = !rest.is_empty()
                    && rest.chars().all(|c| c.is_ascii_digit() || c == ',')
                    && chars.get(i + 1 + rest.chars().count()) == Some(&'}');
                out.push_str(if is_count { "{" } else { "\\{" });
            }
            other => out.push(other),
        }
        i += 1;
    }
    out
}

fn build_regex(pattern: &str, ignore_case: bool) -> Result<Regex, String> {
    RegexBuilder::new(pattern)
        .case_insensitive(ignore_case)
        .size_limit(2 * 1024 * 1024)
        .build()
        .map_err(|e| {
            let reason = e.to_string();
            format!(
                "bad pattern: {}",
                reason.lines().last().unwrap_or(&reason).trim()
            )
        })
}

fn grep(ctx: &mut Ctx, args: &[String]) -> i32 {
    // Long options first, then the short ones.
    let mut short: Vec<String> = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--ignore-case" => short.push("-i".into()),
            "--invert-match" => short.push("-v".into()),
            "--count" => short.push("-c".into()),
            "--only-matching" => short.push("-o".into()),
            "--quiet" | "--silent" => short.push("-q".into()),
            "--extended-regexp" => short.push("-E".into()),
            "--fixed-strings" => short.push("-F".into()),
            "--line-number" => short.push("-n".into()),
            "--color=never" | "--color=auto" | "--colour=never" | "--line-buffered" => {}
            other => short.push(other.to_string()),
        }
    }
    let (flags, mut rest) = match options(&short, "eAmBCf") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "grep", &e),
    };
    let (mut ignore, mut invert, mut count, mut only, mut quiet) =
        (false, false, false, false, false);
    let (mut number_lines, mut word, mut whole, mut list_files) = (false, false, false, false);
    let mut mode = 'G';
    let mut patterns: Vec<String> = Vec::new();
    let (mut after, mut before) = (0usize, 0usize);
    let mut max: Option<usize> = None;
    let mut with_name: Option<bool> = None;
    for (flag, value) in &flags {
        match flag {
            'i' | 'y' => ignore = true,
            'v' => invert = true,
            'c' => count = true,
            'o' => only = true,
            'q' => quiet = true,
            'n' => number_lines = true,
            'w' => word = true,
            'x' => whole = true,
            'l' => list_files = true,
            'E' | 'F' | 'P' | 'G' => mode = *flag,
            'e' => patterns.push(value.clone().unwrap_or_default()),
            'H' => with_name = Some(true),
            'h' => with_name = Some(false),
            'a' | 's' | 'r' | 'R' | 'I' | 'b' | 'U' => {}
            'm' | 'A' | 'B' | 'C' => {
                let n = match number(value, *flag) {
                    Ok(n) => n,
                    Err(e) => return fail(ctx, "grep", &e),
                };
                match flag {
                    'm' => max = Some(n),
                    'A' => after = n,
                    'B' => before = n,
                    _ => {
                        after = n;
                        before = n;
                    }
                }
            }
            other => return fail(ctx, "grep", &format!("unknown option -{other}")),
        }
    }
    if patterns.is_empty() {
        if rest.is_empty() {
            return fail(ctx, "grep", "usage: grep [OPTIONS] PATTERN [FILE...]");
        }
        patterns.push(rest.remove(0));
    }
    // A pattern with newlines is several patterns.
    let alternatives: Vec<String> = patterns
        .iter()
        .flat_map(|p| p.split('\n'))
        .map(|p| match mode {
            'F' => regex::escape(p),
            'E' | 'P' => to_regex(p, true),
            _ => to_regex(p, false),
        })
        .collect();
    let mut pattern = if alternatives.len() == 1 {
        alternatives[0].clone()
    } else {
        alternatives
            .iter()
            .map(|a| format!("(?:{a})"))
            .collect::<Vec<_>>()
            .join("|")
    };
    if word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    if whole {
        pattern = format!("^(?:{pattern})$");
    }
    let regex = match build_regex(&pattern, ignore) {
        Ok(regex) => regex,
        Err(e) => return fail(ctx, "grep", &e),
    };

    let sources: Vec<(Option<String>, String)> = if rest.is_empty() {
        vec![(None, ctx.stdin.read_all())]
    } else {
        let mut sources = Vec::new();
        for file in &rest {
            if file == "-" {
                sources.push((None, ctx.stdin.read_all()));
                continue;
            }
            match ctx.files.read(file) {
                Ok(text) => sources.push((Some(file.clone()), text)),
                Err(e) => {
                    ctx.out.err_line(&format!("grep: {e}"));
                    if rest.len() == 1 {
                        return 2;
                    }
                }
            }
        }
        sources
    };
    let show_name = with_name.unwrap_or(sources.len() > 1);
    let mut any = false;
    for (name, text) in &sources {
        let prefix = match (show_name, name) {
            (true, Some(name)) => format!("{name}:"),
            _ => String::new(),
        };
        let all = lines(text);
        let mut matched = 0usize;
        let mut printed_until = 0usize;
        let mut pending_after = 0usize;
        for (index, line) in all.iter().enumerate() {
            let hit = regex.is_match(line) != invert;
            if !hit {
                if pending_after > 0 && !count && !quiet && !list_files {
                    ctx.out.line(&format!("{prefix}{line}"));
                    printed_until = index + 1;
                    pending_after -= 1;
                }
                continue;
            }
            matched += 1;
            any = true;
            if quiet || count || list_files {
                if quiet || list_files {
                    break;
                }
                if max.is_some_and(|m| matched >= m) {
                    break;
                }
                continue;
            }
            let from = index.saturating_sub(before).max(printed_until).min(index);
            for context in &all[from..index] {
                ctx.out.line(&format!("{prefix}{context}"));
            }
            let numbered = if number_lines {
                format!("{}:", index + 1)
            } else {
                String::new()
            };
            if only && !invert {
                for found in regex.find_iter(line) {
                    if !found.as_str().is_empty() {
                        ctx.out
                            .line(&format!("{prefix}{numbered}{}", found.as_str()));
                    }
                }
            } else {
                ctx.out.line(&format!("{prefix}{numbered}{line}"));
            }
            printed_until = index + 1;
            pending_after = after;
            if max.is_some_and(|m| matched >= m) {
                break;
            }
        }
        if count {
            ctx.out.line(&format!("{prefix}{matched}"));
        }
        if list_files && matched > 0 {
            ctx.out.line(name.as_deref().unwrap_or("(standard input)"));
        }
    }
    i32::from(!any)
}

/// A field list like `1,3-5,7-` as inclusive 1-based ranges.
fn ranges(list: &str) -> Result<Vec<(usize, usize)>, String> {
    let bad = || format!("'{list}' is not a list like 1,3-5,7-");
    list.split(',')
        .map(|part| {
            let (from, to) = match part.split_once('-') {
                Some((a, b)) => (
                    if a.is_empty() {
                        1
                    } else {
                        a.parse().map_err(|_| bad())?
                    },
                    if b.is_empty() {
                        usize::MAX
                    } else {
                        b.parse().map_err(|_| bad())?
                    },
                ),
                None => {
                    let n: usize = part.parse().map_err(|_| bad())?;
                    (n, n)
                }
            };
            if from == 0 || to < from {
                return Err(bad());
            }
            Ok((from, to))
        })
        .collect()
}

fn cut(ctx: &mut Ctx, args: &[String]) -> i32 {
    let mut cleaned = Vec::new();
    let mut out_delim: Option<String> = None;
    for arg in args {
        if let Some(v) = arg.strip_prefix("--output-delimiter=") {
            out_delim = Some(v.to_string());
        } else if let Some(v) = arg.strip_prefix("--delimiter=") {
            cleaned.push(format!("-d{v}"));
        } else if let Some(v) = arg.strip_prefix("--fields=") {
            cleaned.push(format!("-f{v}"));
        } else {
            cleaned.push(arg.clone());
        }
    }
    let (flags, files) = match options(&cleaned, "dfcb") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "cut", &e),
    };
    let mut delimiter = "\t".to_string();
    let mut fields = None;
    let mut chars = None;
    let mut only_delimited = false;
    for (flag, value) in flags {
        match flag {
            'd' => delimiter = value.unwrap_or_default(),
            'f' => fields = value,
            'c' | 'b' => chars = value,
            's' => only_delimited = true,
            other => return fail(ctx, "cut", &format!("unknown option -{other}")),
        }
    }
    let (list, by_field) = match (&fields, &chars) {
        (Some(f), None) => (f, true),
        (None, Some(c)) => (c, false),
        _ => return fail(ctx, "cut", "give -f LIST (fields) or -c LIST (characters)"),
    };
    let ranges = match ranges(list) {
        Ok(ranges) => ranges,
        Err(e) => return fail(ctx, "cut", &e),
    };
    let wanted = |n: usize| ranges.iter().any(|(a, b)| *a <= n && n <= *b);
    let text = match input(ctx, "cut", &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    for line in lines(&text) {
        if by_field {
            if delimiter.is_empty() || !line.contains(delimiter.as_str()) {
                if !only_delimited {
                    ctx.out.line(line);
                }
                continue;
            }
            let picked: Vec<&str> = line
                .split(delimiter.as_str())
                .enumerate()
                .filter(|(i, _)| wanted(i + 1))
                .map(|(_, f)| f)
                .collect();
            ctx.out
                .line(&picked.join(out_delim.as_deref().unwrap_or(&delimiter)));
        } else {
            let picked: String = line
                .chars()
                .enumerate()
                .filter(|(i, _)| wanted(i + 1))
                .map(|(_, c)| c)
                .collect();
            ctx.out.line(&picked);
        }
    }
    0
}

/// The characters of a `tr` set: ranges, classes and escapes spelled out.
fn tr_set(set: &str) -> Vec<char> {
    let chars: Vec<char> = super::parse::unescape(set).chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' && chars.get(i + 1) == Some(&':') {
            if let Some(end) =
                (i + 2..chars.len()).find(|&j| chars[j] == ':' && chars.get(j + 1) == Some(&']'))
            {
                let name: String = chars[i + 2..end].iter().collect();
                let class: Vec<char> = match name.as_str() {
                    "upper" => ('A'..='Z').collect(),
                    "lower" => ('a'..='z').collect(),
                    "digit" => ('0'..='9').collect(),
                    "alpha" => ('a'..='z').chain('A'..='Z').collect(),
                    "alnum" => ('a'..='z').chain('A'..='Z').chain('0'..='9').collect(),
                    "space" => vec![' ', '\t', '\n', '\r', '\x0b', '\x0c'],
                    "blank" => vec![' ', '\t'],
                    "punct" => (33u8..127)
                        .map(char::from)
                        .filter(|c| c.is_ascii_punctuation())
                        .collect(),
                    "print" => (32u8..127).map(char::from).collect(),
                    "cntrl" => (0u8..32).map(char::from).chain(['\x7f']).collect(),
                    _ => Vec::new(),
                };
                out.extend(class);
                i = end + 2;
                continue;
            }
        }
        if chars.get(i + 1) == Some(&'-') && i + 2 < chars.len() && chars[i] <= chars[i + 2] {
            out.extend(chars[i]..=chars[i + 2]);
            i += 3;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

fn tr(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, sets) = match options(args, "") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "tr", &e),
    };
    let (mut delete, mut squeeze, mut complement) = (false, false, false);
    for (flag, _) in &flags {
        match flag {
            'd' => delete = true,
            's' => squeeze = true,
            'c' | 'C' => complement = true,
            other => return fail(ctx, "tr", &format!("unknown option -{other}")),
        }
    }
    let Some(first) = sets.first() else {
        return fail(ctx, "tr", "usage: tr [-d] [-s] [-c] SET1 [SET2]");
    };
    let set1 = tr_set(first);
    let set2 = sets.get(1).map(|s| tr_set(s)).unwrap_or_default();
    let in_set1 = |c: char| set1.contains(&c) != complement;
    let text = ctx.stdin.read_all();
    let mut out = String::with_capacity(text.len());
    let squeeze_set: &[char] = if delete || set2.is_empty() {
        &set1
    } else {
        &set2
    };
    let mut last: Option<char> = None;
    for c in text.chars() {
        let mapped = if delete {
            if in_set1(c) {
                continue;
            }
            c
        } else if !set2.is_empty() && in_set1(c) {
            if complement {
                *set2.last().expect("not empty")
            } else {
                let at = set1.iter().position(|x| *x == c).expect("in set");
                *set2
                    .get(at)
                    .unwrap_or_else(|| set2.last().expect("not empty"))
            }
        } else {
            c
        };
        if squeeze && last == Some(mapped) {
            let squeezable = if delete && sets.len() > 1 {
                set2.contains(&mapped)
            } else if complement && set2.is_empty() {
                !set1.contains(&mapped)
            } else {
                squeeze_set.contains(&mapped)
            };
            if squeezable {
                continue;
            }
        }
        last = Some(mapped);
        out.push(mapped);
    }
    ctx.out.out(&out);
    0
}

fn sort(ctx: &mut Ctx, args: &[String]) -> i32 {
    let mut cleaned = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--reverse" => cleaned.push("-r".into()),
            "--numeric-sort" => cleaned.push("-n".into()),
            "--unique" => cleaned.push("-u".into()),
            "--ignore-case" => cleaned.push("-f".into()),
            "--human-numeric-sort" => cleaned.push("-h".into()),
            "--version-sort" => cleaned.push("-V".into()),
            other => match other.strip_prefix("--field-separator=") {
                Some(v) => cleaned.push(format!("-t{v}")),
                None => match other.strip_prefix("--key=") {
                    Some(v) => cleaned.push(format!("-k{v}")),
                    None => cleaned.push(other.to_string()),
                },
            },
        }
    }
    let (flags, files) = match options(&cleaned, "tk") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "sort", &e),
    };
    let (mut numeric, mut reverse, mut unique, mut fold, mut human, mut version) =
        (false, false, false, false, false, false);
    let mut separator: Option<String> = None;
    let mut keys: Vec<(usize, usize, String)> = Vec::new();
    for (flag, value) in flags {
        match flag {
            'n' | 'g' => numeric = true,
            'r' => reverse = true,
            'u' => unique = true,
            'f' => fold = true,
            'h' => human = true,
            'V' => version = true,
            's' | 'b' => {}
            't' => separator = value,
            'k' => {
                let spec = value.unwrap_or_default();
                let (from, to) = spec.split_once(',').unwrap_or((spec.as_str(), ""));
                let split = |s: &str| -> (usize, String) {
                    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
                    let letters: String = s
                        .chars()
                        .skip(digits.len())
                        .filter(|c| c.is_ascii_alphabetic())
                        .collect();
                    (digits.parse().unwrap_or(0), letters)
                };
                let (start, mut modifiers) = split(from);
                let (end, more) = split(to);
                modifiers.push_str(&more);
                if start == 0 {
                    return fail(ctx, "sort", &format!("-k {spec}: fields count from 1"));
                }
                keys.push((
                    start,
                    if to.is_empty() {
                        usize::MAX
                    } else {
                        end.max(start)
                    },
                    modifiers,
                ));
            }
            other => return fail(ctx, "sort", &format!("unknown option -{other}")),
        }
    }
    let text = match input(ctx, "sort", &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    let key_text = |line: &str, start: usize, end: usize| -> String {
        let fields: Vec<&str> = match &separator {
            Some(sep) if !sep.is_empty() => line.split(sep.as_str()).collect(),
            _ => line.split_whitespace().collect(),
        };
        let joiner = separator
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(" ");
        fields
            .iter()
            .skip(start - 1)
            .take(end.saturating_sub(start - 1))
            .copied()
            .collect::<Vec<_>>()
            .join(joiner)
    };
    let leading_number = |s: &str| -> f64 {
        let s = s.trim_start();
        let mut end = 0;
        for (i, c) in s.char_indices() {
            if c.is_ascii_digit() || c == '.' || (i == 0 && (c == '-' || c == '+')) {
                end = i + 1;
            } else {
                break;
            }
        }
        let mut value: f64 = s[..end].parse().unwrap_or(0.0);
        if human {
            value *= match s[end..].chars().next() {
                Some('K' | 'k') => 1e3,
                Some('M') => 1e6,
                Some('G') => 1e9,
                Some('T') => 1e12,
                _ => 1.0,
            };
        }
        value
    };
    let compare_text = |a: &str, b: &str, modifiers: &str| -> std::cmp::Ordering {
        let is_numeric = numeric
            || human
            || modifiers.contains('n')
            || modifiers.contains('g')
            || modifiers.contains('h');
        let ordering = if is_numeric {
            leading_number(a)
                .partial_cmp(&leading_number(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        } else if version || modifiers.contains('V') {
            version_cmp(a, b)
        } else if fold || modifiers.contains('f') {
            a.to_lowercase().cmp(&b.to_lowercase())
        } else {
            a.cmp(b)
        };
        if modifiers.contains('r') {
            ordering.reverse()
        } else {
            ordering
        }
    };
    let compare = |a: &&str, b: &&str| -> std::cmp::Ordering {
        let mut ordering = std::cmp::Ordering::Equal;
        if keys.is_empty() {
            ordering = compare_text(a, b, "");
        }
        for (start, end, modifiers) in &keys {
            ordering = compare_text(
                &key_text(a, *start, *end),
                &key_text(b, *start, *end),
                modifiers,
            );
            if ordering != std::cmp::Ordering::Equal {
                break;
            }
        }
        // The last resort, like GNU sort: the whole line.
        if ordering == std::cmp::Ordering::Equal && !unique && (!keys.is_empty() || numeric || fold)
        {
            ordering = a.cmp(b);
        }
        if reverse {
            ordering.reverse()
        } else {
            ordering
        }
    };
    let mut all = lines(&text);
    all.sort_by(compare);
    if unique {
        all.dedup_by(|a, b| compare(&&**a, &&**b) == std::cmp::Ordering::Equal);
    }
    for line in all {
        ctx.out.line(line);
    }
    0
}

/// Compares text with runs of digits as numbers (`v1.10` after `v1.9`).
fn version_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let split = |s: &str| -> Vec<(bool, String)> {
        let mut parts: Vec<(bool, String)> = Vec::new();
        for c in s.chars() {
            let digit = c.is_ascii_digit();
            match parts.last_mut() {
                Some((d, text)) if *d == digit => text.push(c),
                _ => parts.push((digit, c.to_string())),
            }
        }
        parts
    };
    let (a, b) = (split(a), split(b));
    for (x, y) in a.iter().zip(&b) {
        let ordering = match (x.0, y.0) {
            (true, true) => {
                let (m, n) = (x.1.trim_start_matches('0'), y.1.trim_start_matches('0'));
                m.len().cmp(&n.len()).then_with(|| m.cmp(n))
            }
            _ => x.1.cmp(&y.1),
        };
        if ordering != std::cmp::Ordering::Equal {
            return ordering;
        }
    }
    a.len().cmp(&b.len())
}

fn uniq(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, files) = match options(args, "") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "uniq", &e),
    };
    let (mut count, mut repeated, mut single, mut ignore) = (false, false, false, false);
    for (flag, _) in &flags {
        match flag {
            'c' => count = true,
            'd' => repeated = true,
            'u' => single = true,
            'i' => ignore = true,
            other => return fail(ctx, "uniq", &format!("unknown option -{other}")),
        }
    }
    let text = match input(ctx, "uniq", &files[..files.len().min(1)]) {
        Ok(text) => text,
        Err(status) => return status,
    };
    let mut groups: Vec<(&str, usize)> = Vec::new();
    for line in lines(&text) {
        match groups.last_mut() {
            Some((last, n)) if *last == line || (ignore && last.eq_ignore_ascii_case(line)) => {
                *n += 1
            }
            _ => groups.push((line, 1)),
        }
    }
    for (line, n) in groups {
        if (repeated && n < 2) || (single && n > 1) {
            continue;
        }
        if count {
            ctx.out.line(&format!("{n:>7} {line}"));
        } else {
            ctx.out.line(line);
        }
    }
    0
}

fn seq(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, numbers) = match options(args, "s") {
        Ok(parsed) => parsed,
        // A negative number is not an option.
        Err(_) => (Vec::new(), args.to_vec()),
    };
    let mut separator = "\n".to_string();
    let mut pad = false;
    let mut numbers = numbers;
    for (flag, value) in flags {
        match flag {
            's' => separator = value.unwrap_or_default(),
            'w' => pad = true,
            // `-1`, `-5`: a negative number.
            other if other.is_ascii_digit() => {
                numbers = args.iter().filter(|a| *a != "-w").cloned().collect();
                break;
            }
            other => return fail(ctx, "seq", &format!("unknown option -{other}")),
        }
    }
    let parsed: Result<Vec<f64>, _> = numbers.iter().map(|n| n.parse::<f64>()).collect();
    let (first, step, last) = match parsed.as_deref() {
        Ok([last]) => (1.0, 1.0, *last),
        Ok([first, last]) => (*first, 1.0, *last),
        Ok([first, step, last]) => (*first, *step, *last),
        _ => return fail(ctx, "seq", "usage: seq [FIRST [STEP]] LAST, with numbers"),
    };
    if step == 0.0 {
        return fail(ctx, "seq", "the step cannot be 0");
    }
    let decimals = numbers
        .iter()
        .map(|n| n.split_once('.').map_or(0, |(_, d)| d.len()))
        .max()
        .unwrap_or(0);
    let width = if pad {
        format!("{:.*}", decimals, last)
            .len()
            .max(format!("{:.*}", decimals, first).len())
    } else {
        0
    };
    let mut value = first;
    let mut printed = false;
    let mut i = 0u64;
    while (step > 0.0 && value <= last + 1e-9) || (step < 0.0 && value >= last - 1e-9) {
        if printed {
            ctx.out.out(&separator);
        }
        ctx.out.out(&format!(
            "{:0>width$.decimals$}",
            value,
            width = width,
            decimals = decimals
        ));
        printed = true;
        i += 1;
        value = first + step * i as f64;
        if ctx.out.overflowed() {
            break;
        }
    }
    if printed {
        ctx.out.out("\n");
    }
    0
}

fn tee(ctx: &mut Ctx, args: &[String]) -> i32 {
    let append = args.iter().any(|a| a == "-a" || a == "--append");
    let text = ctx.stdin.read_all();
    let mut status = 0;
    for file in args
        .iter()
        .filter(|a| !a.starts_with('-') || a.as_str() == "-")
    {
        if let Err(e) = ctx.files.write(file, &text, append) {
            ctx.out.err_line(&format!("tee: {e}"));
            status = 1;
        }
    }
    ctx.out.out(&text);
    status
}

fn tac(ctx: &mut Ctx, args: &[String]) -> i32 {
    let text = match input(ctx, "tac", args) {
        Ok(text) => text,
        Err(status) => return status,
    };
    for line in lines(&text).iter().rev() {
        ctx.out.line(line);
    }
    0
}

fn rev(ctx: &mut Ctx, args: &[String]) -> i32 {
    let text = match input(ctx, "rev", args) {
        Ok(text) => text,
        Err(status) => return status,
    };
    for line in lines(&text) {
        ctx.out.line(&line.chars().rev().collect::<String>());
    }
    0
}

fn nl(ctx: &mut Ctx, args: &[String]) -> i32 {
    let files: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .cloned()
        .collect();
    let text = match input(ctx, "nl", &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    let mut n = 0;
    for line in lines(&text) {
        if line.is_empty() {
            ctx.out.line("");
        } else {
            n += 1;
            ctx.out.line(&format!("{n:>6}\t{line}"));
        }
    }
    0
}

fn paste(ctx: &mut Ctx, args: &[String]) -> i32 {
    let (flags, files) = match options(args, "d") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "paste", &e),
    };
    let mut delimiter = "\t".to_string();
    let mut serial = false;
    for (flag, value) in flags {
        match flag {
            'd' => delimiter = super::parse::unescape(&value.unwrap_or_default()),
            's' => serial = true,
            other => return fail(ctx, "paste", &format!("unknown option -{other}")),
        }
    }
    if !serial {
        return fail(
            ctx,
            "paste",
            "only `paste -s` (join all lines) is supported",
        );
    }
    let text = match input(ctx, "paste", &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    let delimiters: Vec<char> = delimiter.chars().collect();
    let mut out = String::new();
    for (i, line) in lines(&text).iter().enumerate() {
        if i > 0 && !delimiters.is_empty() {
            out.push(delimiters[(i - 1) % delimiters.len()]);
        }
        out.push_str(line);
    }
    ctx.out.line(&out);
    0
}

fn base64(ctx: &mut Ctx, args: &[String]) -> i32 {
    use base64::Engine;
    let (flags, files) = match options(args, "w") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "base64", &e),
    };
    let mut decode = false;
    for (flag, _) in &flags {
        match flag {
            'd' | 'D' => decode = true,
            'w' | 'i' => {}
            other => return fail(ctx, "base64", &format!("unknown option -{other}")),
        }
    }
    let decode = decode || args.iter().any(|a| a == "--decode");
    let files: Vec<String> = files.into_iter().filter(|f| !f.starts_with("--")).collect();
    let text = match input(ctx, "base64", &files) {
        Ok(text) => text,
        Err(status) => return status,
    };
    if decode {
        let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(compact.trim_end_matches('='))
            .or_else(|_| {
                base64::engine::general_purpose::STANDARD_NO_PAD
                    .decode(compact.trim_end_matches('='))
            })
            .or_else(|_| {
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(compact.trim_end_matches('='))
            });
        match bytes {
            // The shell carries text: bytes that are not UTF-8 become U+FFFD.
            Ok(bytes) => ctx.out.out(&String::from_utf8_lossy(&bytes)),
            Err(_) => return fail(ctx, "base64", "invalid input"),
        }
    } else {
        ctx.out
            .line(&base64::engine::general_purpose::STANDARD.encode(text.as_bytes()));
    }
    0
}

fn sha256sum(ctx: &mut Ctx, args: &[String]) -> i32 {
    use sha2::{Digest, Sha256};
    let files: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .cloned()
        .collect();
    let hex_of = |text: &str| hex::encode(Sha256::digest(text.as_bytes()));
    if files.is_empty() {
        let text = ctx.stdin.read_all();
        ctx.out.line(&format!("{}  -", hex_of(&text)));
        return 0;
    }
    let mut status = 0;
    for file in &files {
        match ctx.files.read(file) {
            Ok(text) => ctx.out.line(&format!("{}  {file}", hex_of(&text))),
            Err(e) => {
                ctx.out.err_line(&format!("sha256sum: {e}"));
                status = 1;
            }
        }
    }
    status
}

fn basename(ctx: &mut Ctx, args: &[String]) -> i32 {
    let Some(path) = args.first() else {
        return fail(ctx, "basename", "usage: basename PATH [SUFFIX]");
    };
    let mut name = path
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .to_string();
    if let Some(suffix) = args.get(1) {
        if name != *suffix {
            name = name
                .strip_suffix(suffix.as_str())
                .unwrap_or(&name)
                .to_string();
        }
    }
    ctx.out.line(&name);
    0
}

fn dirname(ctx: &mut Ctx, args: &[String]) -> i32 {
    let Some(path) = args.first() else {
        return fail(ctx, "dirname", "usage: dirname PATH");
    };
    let trimmed = path.trim_end_matches('/');
    let dir = match trimmed.rfind('/') {
        Some(0) => "/",
        Some(at) => &trimmed[..at],
        None => ".",
    };
    ctx.out.line(dir);
    0
}

fn touch(ctx: &mut Ctx, args: &[String]) -> i32 {
    let mut status = 0;
    for file in args.iter().filter(|a| !a.starts_with('-')) {
        if !ctx.files.exists(file) {
            if let Err(e) = ctx.files.write(file, "", false) {
                ctx.out.err_line(&format!("touch: {e}"));
                status = 1;
            }
        }
    }
    status
}

fn rm(ctx: &mut Ctx, args: &[String]) -> i32 {
    let force = args.iter().any(|a| a.starts_with('-') && a.contains('f'));
    let recursive = args
        .iter()
        .any(|a| a.starts_with('-') && (a.contains('r') || a.contains('R')));
    let mut status = 0;
    for file in args.iter().filter(|a| !a.starts_with('-')) {
        let removed = ctx.files.remove(file) || (recursive && ctx.files.remove_dir(file) > 0);
        if !removed && !force {
            ctx.out
                .err_line(&format!("rm: {file}: No such file or directory"));
            status = 1;
        }
    }
    status
}

fn ls(ctx: &mut Ctx, args: &[String]) -> i32 {
    let long = args.iter().any(|a| a.starts_with('-') && a.contains('l'));
    let mut targets: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with('-'))
        .cloned()
        .collect();
    if targets.is_empty() {
        targets.push(".".into());
    }
    let mut status = 0;
    for target in &targets {
        let resolved = ctx.files.resolve(target);
        if ctx.files.exists(target) && resolved != "/dev/null" {
            let size = ctx.files.read(target).map(|t| t.len()).unwrap_or(0);
            ctx.out.line(&if long {
                format!("{size:>8} {target}")
            } else {
                target.clone()
            });
            continue;
        }
        let prefix = if resolved == "/" {
            "/".to_string()
        } else {
            format!("{resolved}/")
        };
        let mut names: Vec<(String, Option<usize>)> = Vec::new();
        for path in ctx.files.paths() {
            if let Some(rest) = path.strip_prefix(&prefix) {
                let (name, is_file) = match rest.split_once('/') {
                    Some((dir, _)) => (format!("{dir}/"), false),
                    None => (rest.to_string(), true),
                };
                if !names.iter().any(|(n, _)| *n == name) {
                    let size = is_file.then(|| ctx.files.read(path).map(|t| t.len()).unwrap_or(0));
                    names.push((name, size));
                }
            }
        }
        if names.is_empty() && !ctx.files.is_dir(target) {
            ctx.out
                .err_line(&format!("ls: {target}: No such file or directory"));
            status = 2;
            continue;
        }
        for (name, size) in names {
            ctx.out.line(&match (long, size) {
                (true, Some(size)) => format!("{size:>8} {name}"),
                (true, None) => format!("{:>8} {name}", "-"),
                _ => name,
            });
        }
    }
    status
}

fn test(ctx: &mut Ctx, args: &[String]) -> i32 {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut pos = 0;
    match test_or(&args, &mut pos, ctx.files) {
        Ok(value) if pos == args.len() => i32::from(!value),
        Ok(_) => fail(ctx, "test", &format!("unexpected `{}`", args[pos])),
        Err(e) => fail(ctx, "test", &e),
    }
}

fn test_or(args: &[&str], pos: &mut usize, files: &Files) -> Result<bool, String> {
    let mut value = test_and(args, pos, files)?;
    while args.get(*pos) == Some(&"-o") {
        *pos += 1;
        value = test_and(args, pos, files)? || value;
    }
    Ok(value)
}

fn test_and(args: &[&str], pos: &mut usize, files: &Files) -> Result<bool, String> {
    let mut value = test_not(args, pos, files)?;
    while args.get(*pos) == Some(&"-a") {
        *pos += 1;
        value = test_not(args, pos, files)? && value;
    }
    Ok(value)
}

fn test_not(args: &[&str], pos: &mut usize, files: &Files) -> Result<bool, String> {
    if args.get(*pos) == Some(&"!") && args.len() - *pos > 1 {
        *pos += 1;
        return Ok(!test_not(args, pos, files)?);
    }
    if args.get(*pos) == Some(&"(") {
        *pos += 1;
        let value = test_or(args, pos, files)?;
        if args.get(*pos) != Some(&")") {
            return Err("`(` without `)`".into());
        }
        *pos += 1;
        return Ok(value);
    }
    test_primary(args, pos, files)
}

/// A binary test on two strings, shared with `[[ ]]`. `None`: not an operator.
pub fn binary_test(left: &str, op: &str, right: &str) -> Option<Result<bool, String>> {
    let int = |s: &str| -> Result<i64, String> {
        s.trim()
            .parse()
            .map_err(|_| format!("{s}: integer expression expected"))
    };
    let numeric =
        |f: fn(&i64, &i64) -> bool| Some(int(left).and_then(|a| int(right).map(|b| f(&a, &b))));
    match op {
        "=" | "==" => Some(Ok(left == right)),
        "!=" => Some(Ok(left != right)),
        "<" => Some(Ok(left < right)),
        ">" => Some(Ok(left > right)),
        "-eq" => numeric(i64::eq),
        "-ne" => numeric(i64::ne),
        "-lt" => numeric(i64::lt),
        "-le" => numeric(i64::le),
        "-gt" => numeric(i64::gt),
        "-ge" => numeric(i64::ge),
        _ => None,
    }
}

/// A unary test like `-z` or `-f`, shared with `[[ ]]`.
pub fn unary_test(op: &str, operand: &str, files: &Files) -> Option<bool> {
    Some(match op {
        "-z" => operand.is_empty(),
        "-n" => !operand.is_empty(),
        "-e" | "-f" | "-r" | "-w" => {
            files.exists(operand) && files.resolve(operand) != "/dev/null"
                || (op == "-e" && files.is_dir(operand))
        }
        "-s" => files.read(operand).is_ok_and(|t| !t.is_empty()),
        "-d" => files.is_dir(operand),
        "-x" | "-L" | "-h" => false,
        _ => return None,
    })
}

fn test_primary(args: &[&str], pos: &mut usize, files: &Files) -> Result<bool, String> {
    let left = args.get(*pos).ok_or("an operand is missing")?;
    if let Some(op) = args.get(*pos + 1) {
        if let Some(right) = args.get(*pos + 2) {
            if let Some(result) = binary_test(left, op, right) {
                *pos += 3;
                return result;
            }
        }
    }
    if let Some(operand) = args.get(*pos + 1) {
        if left.starts_with('-') && left.len() == 2 {
            if let Some(value) = unary_test(left, operand, files) {
                *pos += 2;
                return Ok(value);
            }
        }
    }
    *pos += 1;
    Ok(!left.is_empty())
}

struct SedCommand {
    start: Option<SedAddress>,
    end: Option<SedAddress>,
    negate: bool,
    action: SedAction,
}

enum SedAddress {
    Line(usize),
    Last,
    Pattern(Regex),
}

enum SedAction {
    Substitute {
        regex: Regex,
        with: String,
        global: bool,
        print: bool,
        nth: usize,
    },
    Delete,
    Print,
    Quit,
}

fn sed_address(
    chars: &[char],
    i: &mut usize,
    extended: bool,
) -> Result<Option<SedAddress>, String> {
    match chars.get(*i) {
        Some(c) if c.is_ascii_digit() => {
            let start = *i;
            while chars.get(*i).is_some_and(|c| c.is_ascii_digit()) {
                *i += 1;
            }
            let n: String = chars[start..*i].iter().collect();
            Ok(Some(SedAddress::Line(
                n.parse().map_err(|_| "bad line number")?,
            )))
        }
        Some('$') => {
            *i += 1;
            Ok(Some(SedAddress::Last))
        }
        Some('/') => {
            *i += 1;
            let pattern = sed_until(chars, i, '/')?;
            let mut ignore = false;
            if chars.get(*i) == Some(&'I') {
                ignore = true;
                *i += 1;
            }
            Ok(Some(SedAddress::Pattern(build_regex(
                &to_regex(&pattern, extended),
                ignore,
            )?)))
        }
        _ => Ok(None),
    }
}

/// Text up to an unescaped `delimiter`, which is consumed. An escaped
/// delimiter is the delimiter itself; other escapes are kept.
fn sed_until(chars: &[char], i: &mut usize, delimiter: char) -> Result<String, String> {
    let mut text = String::new();
    loop {
        match chars.get(*i) {
            None => return Err(format!("unterminated `{delimiter}`")),
            Some(c) if *c == delimiter => {
                *i += 1;
                return Ok(text);
            }
            Some('\\') if chars.get(*i + 1) == Some(&delimiter) => {
                if delimiter == '/' || !"|(){}+?.*[]^$".contains(delimiter) {
                    text.push(delimiter);
                } else {
                    text.push('\\');
                    text.push(delimiter);
                }
                *i += 2;
            }
            Some('\\') => {
                text.push('\\');
                if let Some(next) = chars.get(*i + 1) {
                    text.push(*next);
                }
                *i += 2;
            }
            Some(c) => {
                text.push(*c);
                *i += 1;
            }
        }
    }
}

fn sed_parse(script: &str, extended: bool) -> Result<Vec<SedCommand>, String> {
    let chars: Vec<char> = script.chars().collect();
    let mut commands = Vec::new();
    let mut i = 0;
    loop {
        while chars.get(i).is_some_and(|c| c.is_whitespace() || *c == ';') {
            i += 1;
        }
        if i >= chars.len() {
            break;
        }
        let start = sed_address(&chars, &mut i, extended)?;
        let mut end = None;
        if start.is_some() && chars.get(i) == Some(&',') {
            i += 1;
            end = sed_address(&chars, &mut i, extended)?;
            if end.is_none() {
                return Err("an address is missing after `,`".into());
            }
        }
        while chars.get(i) == Some(&' ') {
            i += 1;
        }
        let negate = chars.get(i) == Some(&'!');
        if negate {
            i += 1;
        }
        let action = match chars.get(i) {
            Some('d') => {
                i += 1;
                SedAction::Delete
            }
            Some('p') => {
                i += 1;
                SedAction::Print
            }
            Some('q') => {
                i += 1;
                SedAction::Quit
            }
            Some('s') => {
                i += 1;
                let delimiter = *chars
                    .get(i)
                    .ok_or("`s` needs a pattern: s/pattern/replacement/")?;
                i += 1;
                let pattern = sed_until(&chars, &mut i, delimiter)?;
                let replacement = sed_until(&chars, &mut i, delimiter)?;
                let (mut global, mut print, mut ignore, mut nth) = (false, false, false, 0usize);
                while let Some(flag) = chars.get(i) {
                    match flag {
                        'g' => global = true,
                        'p' => print = true,
                        'i' | 'I' => ignore = true,
                        d if d.is_ascii_digit() => {
                            nth = nth * 10 + d.to_digit(10).unwrap_or(0) as usize
                        }
                        _ => break,
                    }
                    i += 1;
                }
                SedAction::Substitute {
                    regex: build_regex(&to_regex(&pattern, extended), ignore)?,
                    with: sed_replacement(&replacement),
                    global,
                    print,
                    nth,
                }
            }
            Some(other) => {
                return Err(format!(
                    "command `{other}` is not supported: this sed knows s, d, p and q"
                ))
            }
            None => return Err("a command is missing".into()),
        };
        commands.push(SedCommand {
            start,
            end,
            negate,
            action,
        });
    }
    Ok(commands)
}

/// A sed replacement (`&`, `\1`, `\n`) as a `regex` replacement.
fn sed_replacement(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => match chars.next() {
                Some(d) if d.is_ascii_digit() => out.push_str(&format!("${{{d}}}")),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('&') => out.push('&'),
                Some(other) => out.push(other),
                None => out.push('\\'),
            },
            '&' => out.push_str("${0}"),
            '$' => out.push_str("$$"),
            other => out.push(other),
        }
    }
    out
}

fn sed(ctx: &mut Ctx, args: &[String]) -> i32 {
    let cleaned: Vec<String> = args
        .iter()
        .map(|a| match a.as_str() {
            "--quiet" | "--silent" => "-n".into(),
            "--regexp-extended" => "-E".into(),
            "--in-place" => "-i".into(),
            other => other.to_string(),
        })
        .collect();
    let (flags, mut rest) = match options(&cleaned, "e") {
        Ok(parsed) => parsed,
        Err(e) => return fail(ctx, "sed", &e),
    };
    let (mut quiet, mut extended, mut in_place) = (false, false, false);
    let mut scripts = Vec::new();
    for (flag, value) in flags {
        match flag {
            'n' => quiet = true,
            'E' | 'r' => extended = true,
            'i' => in_place = true,
            'e' => scripts.push(value.unwrap_or_default()),
            other => return fail(ctx, "sed", &format!("unknown option -{other}")),
        }
    }
    if scripts.is_empty() {
        if rest.is_empty() {
            return fail(ctx, "sed", "usage: sed [-n] [-E] [-i] SCRIPT [FILE...]");
        }
        scripts.push(rest.remove(0));
    }
    let commands = match sed_parse(&scripts.join("\n"), extended) {
        Ok(commands) => commands,
        Err(e) => return fail(ctx, "sed", &e),
    };
    if in_place {
        if rest.is_empty() {
            return fail(ctx, "sed", "-i needs a file");
        }
        for file in &rest {
            let text = match ctx.files.read(file) {
                Ok(text) => text,
                Err(e) => {
                    ctx.out.err_line(&format!("sed: {e}"));
                    return 1;
                }
            };
            let edited = sed_apply(&commands, &text, quiet);
            if let Err(e) = ctx.files.write(file, &edited, false) {
                ctx.out.err_line(&format!("sed: {e}"));
                return 1;
            }
        }
        return 0;
    }
    let text = match input(ctx, "sed", &rest) {
        Ok(text) => text,
        Err(status) => return status,
    };
    ctx.out.out(&sed_apply(&commands, &text, quiet));
    0
}

fn sed_apply(commands: &[SedCommand], text: &str, quiet: bool) -> String {
    let all = lines(text);
    let total = all.len();
    let mut active = vec![false; commands.len()];
    let mut out = String::new();
    'lines: for (index, line) in all.iter().enumerate() {
        let number = index + 1;
        let mut current = line.to_string();
        let mut deleted = false;
        let mut quit = false;
        for (command, in_range) in commands.iter().zip(active.iter_mut()) {
            let hits = |address: &SedAddress, text: &str| match address {
                SedAddress::Line(n) => *n == number,
                SedAddress::Last => number == total,
                SedAddress::Pattern(regex) => regex.is_match(text),
            };
            let selected = match (&command.start, &command.end) {
                (None, _) => true,
                (Some(start), None) => hits(start, &current),
                (Some(start), Some(end)) => {
                    if *in_range {
                        let ends = match end {
                            SedAddress::Line(n) => number >= *n,
                            other => hits(other, &current),
                        };
                        if ends {
                            *in_range = false;
                        }
                        true
                    } else if hits(start, &current) {
                        // A range whose end line is already behind covers one line.
                        *in_range = !matches!(end, SedAddress::Line(n) if *n <= number);
                        true
                    } else {
                        false
                    }
                }
            };
            if selected == command.negate {
                continue;
            }
            match &command.action {
                SedAction::Delete => {
                    deleted = true;
                    break;
                }
                SedAction::Print => {
                    out.push_str(&current);
                    out.push('\n');
                }
                SedAction::Quit => {
                    quit = true;
                    break;
                }
                SedAction::Substitute {
                    regex,
                    with,
                    global,
                    print,
                    nth,
                } => {
                    let replaced = if *global && *nth == 0 {
                        regex.replace_all(&current, with.as_str()).to_string()
                    } else if *nth > 1 {
                        let mut seen = 0;
                        regex
                            .replace_all(&current, |caps: &regex::Captures| {
                                seen += 1;
                                if seen == *nth || (*global && seen > *nth) {
                                    let mut expanded = String::new();
                                    caps.expand(with, &mut expanded);
                                    expanded
                                } else {
                                    caps[0].to_string()
                                }
                            })
                            .to_string()
                    } else {
                        regex.replace(&current, with.as_str()).to_string()
                    };
                    let changed = regex.is_match(&current);
                    current = replaced;
                    if changed && *print {
                        out.push_str(&current);
                        out.push('\n');
                    }
                }
            }
        }
        if !deleted && !quiet {
            out.push_str(&current);
            out.push('\n');
        }
        if quit {
            break 'lines;
        }
    }
    out
}

/// Days since 1970-01-01 for a date (Howard Hinnant's algorithm).
pub fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The date of a day count since 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

const WEEKDAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];
const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// `2026-01-31`, `2026-01-31T10:00:00Z`, `@seconds`, `now`, `today`,
/// `tomorrow`, `yesterday`, each with `+7 days`, `-1 month`, `3 weeks ago`
/// after it. Seconds since 1970 (UTC).
fn parse_when(text: &str, now: i64) -> Option<i64> {
    let text = text.trim();
    let mut words: Vec<&str> = text.split_whitespace().collect();
    let mut secs = now;
    if let Some(first) = words.first().copied() {
        let lower = first.to_lowercase();
        let day_start = now - now.rem_euclid(86_400);
        let base = if let Some(epoch) = first.strip_prefix('@') {
            Some(epoch.parse::<i64>().ok()?)
        } else if lower == "now" {
            Some(now)
        } else if lower == "today" {
            Some(day_start)
        } else if lower == "tomorrow" {
            Some(day_start + 86_400)
        } else if lower == "yesterday" {
            Some(day_start - 86_400)
        } else if first.chars().next().is_some_and(|c| c.is_ascii_digit()) && first.contains('-') {
            let (date, time) = match first.split_once('T') {
                Some((d, t)) => (d, Some(t.to_string())),
                None => (first, None),
            };
            let mut parts = date.split('-');
            let y: i64 = parts.next()?.parse().ok()?;
            let m: i64 = parts.next()?.parse().ok()?;
            let d: i64 = parts.next()?.parse().ok()?;
            if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
                return None;
            }
            let mut value = days_from_civil(y, m, d) * 86_400;
            // The time may be the next word: `2026-01-31 10:00`.
            let time = time.or_else(|| {
                let next = words
                    .get(1)
                    .filter(|w| w.contains(':'))
                    .map(|w| w.to_string());
                if next.is_some() {
                    words.remove(1);
                }
                next
            });
            if let Some(time) = time {
                let time = time.trim_end_matches('Z');
                let time = time.split(['+', '.']).next().unwrap_or(time);
                let mut parts = time.split(':');
                let h: i64 = parts.next()?.parse().ok()?;
                let min: i64 = parts.next().unwrap_or("0").parse().ok()?;
                let s: i64 = parts.next().unwrap_or("0").parse().ok()?;
                value += h * 3600 + min * 60 + s;
            }
            Some(value)
        } else {
            None
        };
        if let Some(base) = base {
            secs = base;
            words.remove(0);
        }
    }
    // Relative parts: [+-]N unit [ago]
    let mut i = 0;
    while i < words.len() {
        let mut word = words[i].to_string();
        let mut sign = 1i64;
        if word == "+" || word == "-" {
            sign = if word == "-" { -1 } else { 1 };
            i += 1;
            word = words.get(i)?.to_string();
        }
        if word == "next" || word == "last" {
            sign = if word == "last" { -1 } else { 1 };
            word = "1".into();
        }
        let n: i64 = word.parse().ok()?;
        let unit = words.get(i + 1)?.to_lowercase();
        let unit = unit.trim_end_matches('s');
        i += 2;
        let mut amount = sign * n;
        if words.get(i).is_some_and(|w| w.eq_ignore_ascii_case("ago")) {
            amount = -amount;
            i += 1;
        }
        match unit {
            "second" | "sec" => secs += amount,
            "minute" | "min" => secs += amount * 60,
            "hour" => secs += amount * 3600,
            "day" => secs += amount * 86_400,
            "week" => secs += amount * 7 * 86_400,
            "fortnight" => secs += amount * 14 * 86_400,
            "month" | "year" => {
                let (y, m, d) = civil_from_days(secs.div_euclid(86_400));
                let months = y * 12 + (m - 1) + if unit == "year" { amount * 12 } else { amount };
                let days = days_from_civil(months.div_euclid(12), months.rem_euclid(12) + 1, d);
                secs = days * 86_400 + secs.rem_euclid(86_400);
            }
            _ => return None,
        }
    }
    Some(secs)
}

/// Formats seconds since 1970 (UTC) with `strftime` conversions.
pub fn format_time(format: &str, secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let (h, min, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    let weekday = (days + 4).rem_euclid(7) as usize;
    let year_day = days - days_from_civil(y, 1, 1) + 1;
    let mut out = String::new();
    let mut chars = format.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            out.push(c);
            continue;
        }
        let Some(mut conv) = chars.next() else {
            out.push('%');
            break;
        };
        // `%-d`: no padding.
        let unpadded = conv == '-';
        if unpadded {
            conv = chars.next().unwrap_or('%');
        }
        let two = |n: i64| {
            if unpadded {
                n.to_string()
            } else {
                format!("{n:02}")
            }
        };
        match conv {
            'Y' => out.push_str(&y.to_string()),
            'y' => out.push_str(&format!("{:02}", y.rem_euclid(100))),
            'm' => out.push_str(&two(m)),
            'd' => out.push_str(&two(d)),
            'e' => out.push_str(&format!("{d:>2}")),
            'H' => out.push_str(&two(h)),
            'I' => out.push_str(&two(if h % 12 == 0 { 12 } else { h % 12 })),
            'M' => out.push_str(&two(min)),
            'S' => out.push_str(&two(s)),
            'p' => out.push_str(if h < 12 { "AM" } else { "PM" }),
            's' => out.push_str(&secs.to_string()),
            'j' => out.push_str(&format!("{year_day:03}")),
            'u' => out.push_str(&(if weekday == 0 { 7 } else { weekday }).to_string()),
            'w' => out.push_str(&weekday.to_string()),
            'a' => out.push_str(&WEEKDAYS[weekday][..3]),
            'A' => out.push_str(WEEKDAYS[weekday]),
            'b' | 'h' => out.push_str(&MONTHS[(m - 1) as usize][..3]),
            'B' => out.push_str(MONTHS[(m - 1) as usize]),
            'F' => out.push_str(&format!("{y}-{m:02}-{d:02}")),
            'T' => out.push_str(&format!("{h:02}:{min:02}:{s:02}")),
            'R' => out.push_str(&format!("{h:02}:{min:02}")),
            'D' => out.push_str(&format!("{m:02}/{d:02}/{:02}", y.rem_euclid(100))),
            'Z' => out.push_str("UTC"),
            'z' => out.push_str("+0000"),
            'N' => out.push_str("000000000"),
            'n' => out.push('\n'),
            't' => out.push('\t'),
            '%' => out.push('%'),
            other => {
                out.push('%');
                out.push(other);
            }
        }
    }
    out
}

fn date(ctx: &mut Ctx, args: &[String]) -> i32 {
    let now = ctx.now_ms.div_euclid(1000);
    let mut secs = now;
    let mut format = "%a %b %e %H:%M:%S UTC %Y".to_string();
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "-u" || arg == "--utc" || arg == "--universal" {
        } else if arg == "-d"
            || arg == "--date"
            || arg.starts_with("--date=")
            || (arg.starts_with("-d") && arg.len() > 2)
        {
            let when = if let Some(v) = arg.strip_prefix("--date=") {
                v.to_string()
            } else if arg.starts_with("-d") && arg.len() > 2 {
                arg[2..].to_string()
            } else {
                i += 1;
                match args.get(i) {
                    Some(v) => v.clone(),
                    None => return fail(ctx, "date", "option -d needs a value"),
                }
            };
            match parse_when(&when, now) {
                Some(value) => secs = value,
                None => {
                    return fail(
                        ctx,
                        "date",
                        &format!("cannot read the date '{when}'. Give YYYY-MM-DD, YYYY-MM-DDTHH:MM:SSZ or @seconds, with '+7 days' or '2 weeks ago' after it"),
                    )
                }
            }
        } else if arg == "-I" || arg == "--iso-8601" || arg == "-Idate" {
            format = "%F".into();
        } else if arg == "-Iseconds" || arg == "--iso-8601=seconds" {
            format = "%FT%T+00:00".into();
        } else if let Some(f) = arg.strip_prefix('+') {
            format = f.to_string();
        } else {
            return fail(
                ctx,
                "date",
                &format!("unknown argument {arg}. Times are UTC: this shell has no time zones"),
            );
        }
        i += 1;
    }
    ctx.out.line(&format_time(&format, secs));
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs one command on `stdin`, with a file `f.txt` holding `a\nb\nc\n`.
    fn run_with(name: &str, args: &[&str], stdin: &str) -> (String, String, i32) {
        let mut files = Files::new(1 << 20, 16);
        files.write("f.txt", "a\nb\nc\n", false).unwrap();
        let mut input = Stdin::new(stdin.to_string());
        let mut out = Output::new(1 << 20);
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let status = run(
            name,
            &args,
            &mut Ctx {
                stdin: &mut input,
                files: &mut files,
                out: &mut out,
                now_ms: 1_780_000_000_000,
            },
        )
        .expect("a text command");
        (out.stdout(), out.stderr(), status)
    }

    fn ok(name: &str, args: &[&str], stdin: &str) -> String {
        let (out, err, status) = run_with(name, args, stdin);
        assert_eq!(status, 0, "{name} {args:?}: {err}");
        out
    }

    #[test]
    fn echo_and_printf() {
        assert_eq!(ok("echo", &["a", "b"], ""), "a b\n");
        assert_eq!(ok("echo", &["-n", "a"], ""), "a");
        assert_eq!(ok("echo", &["-e", r"a\tb"], ""), "a\tb\n");
        assert_eq!(
            ok("printf", &["%s=%d\\n", "a", "1", "b", "2"], ""),
            "a=1\nb=2\n"
        );
        assert_eq!(
            ok(
                "printf",
                &["%5.2f|%-4s|%03d|%x", "3.14159", "ab", "7", "255"],
                ""
            ),
            " 3.14|ab  |007|ff"
        );
        assert_eq!(ok("printf", &["100%%\\n"], ""), "100%\n");
        assert_eq!(ok("printf", &["%s\\n"], ""), "\n");
        assert_eq!(run_with("printf", &["%d", "x"], "").2, 1);
    }

    #[test]
    fn head_and_tail() {
        let text = "1\n2\n3\n4\n5\n";
        assert_eq!(ok("head", &["-2"], text), "1\n2\n");
        assert_eq!(ok("head", &["-n", "2"], text), "1\n2\n");
        assert_eq!(ok("head", &["-n2"], text), "1\n2\n");
        assert_eq!(ok("head", &["-n", "-2"], text), "1\n2\n3\n");
        assert_eq!(ok("head", &["-c", "3"], text), "1\n2");
        assert_eq!(ok("head", &["-1", "f.txt"], ""), "a\n");
        assert_eq!(ok("tail", &["-2"], text), "4\n5\n");
        assert_eq!(ok("tail", &["-n", "+4"], text), "4\n5\n");
        assert_eq!(ok("tail", &["-n", "1", "f.txt"], ""), "c\n");
        assert_eq!(ok("head", &[], "x"), "x\n");
        assert_eq!(run_with("head", &["missing.txt"], "").2, 1);
        assert_eq!(run_with("head", &["-z"], "").2, 2);
    }

    #[test]
    fn counts() {
        assert_eq!(ok("wc", &["-l"], "a\nb\n"), "2\n");
        assert_eq!(ok("wc", &["-w"], "a b\nc\n"), "3\n");
        assert_eq!(ok("wc", &["-c"], "héé\n"), "6\n");
        assert_eq!(ok("wc", &["-m"], "héé\n"), "4\n");
        assert_eq!(ok("wc", &["-l", "f.txt"], ""), "3 f.txt\n");
        assert_eq!(ok("wc", &[], "a b\n"), "      1       2       4\n");
    }

    #[test]
    fn grep_options() {
        let text = "Apple pie\nbanana\ncherry Pie\n";
        assert_eq!(ok("grep", &["pie"], text), "Apple pie\n");
        assert_eq!(ok("grep", &["-i", "pie"], text), "Apple pie\ncherry Pie\n");
        assert_eq!(ok("grep", &["-v", "an"], text), "Apple pie\ncherry Pie\n");
        assert_eq!(ok("grep", &["-c", "an"], text), "1\n");
        assert_eq!(ok("grep", &["-n", "an"], text), "2:banana\n");
        assert_eq!(ok("grep", &["-o", "an"], text), "an\nan\n");
        assert_eq!(
            ok("grep", &["-iE", "^(apple|cherry)"], text),
            "Apple pie\ncherry Pie\n"
        );
        assert_eq!(
            ok("grep", &["-E", "a{2}|n{1}a$"], "baa\nbanana\nx\n"),
            "baa\nbanana\n"
        );
        assert_eq!(ok("grep", &["a\\|c"], "a\nb\nc\n"), "a\nc\n");
        assert_eq!(ok("grep", &["a|c"], "a|c\nc\n"), "a|c\n");
        assert_eq!(ok("grep", &["-F", "a.c"], "abc\na.c\n"), "a.c\n");
        assert_eq!(ok("grep", &["-w", "an"], "an\nbanana\n"), "an\n");
        assert_eq!(ok("grep", &["-x", "an"], "an\nan x\n"), "an\n");
        assert_eq!(ok("grep", &["-m", "1", "a"], "a\na\n"), "a\n");
        assert_eq!(ok("grep", &["-A1", "b"], "a\nb\nc\nd\n"), "b\nc\n");
        assert_eq!(ok("grep", &["-B1", "c"], "a\nb\nc\nd\n"), "b\nc\n");
        assert_eq!(ok("grep", &["-e", "a", "-e", "c", "f.txt"], ""), "a\nc\n");
        assert_eq!(ok("grep", &["-q", "b", "f.txt"], ""), "");
        assert_eq!(ok("grep", &["[[:digit:]]\\+"], "a1\nb\n"), "a1\n");
        assert_eq!(
            ok("grep", &["\"status\":\"done\""], "{\"status\":\"done\"}\n"),
            "{\"status\":\"done\"}\n"
        );
        assert_eq!(run_with("grep", &["zzz"], text).2, 1);
        assert_eq!(run_with("grep", &["("], text).2, 1);
        let (_, err, status) = run_with("grep", &["-E", "("], text);
        assert_eq!(status, 2);
        assert!(err.contains("bad pattern"), "{err}");
        assert_eq!(run_with("grep", &["x", "nope.txt"], "").2, 2);
    }

    #[test]
    fn cut_and_tr() {
        assert_eq!(ok("cut", &["-d,", "-f2"], "a,b,c\n1,2,3\n"), "b\n2\n");
        assert_eq!(ok("cut", &["-d", ",", "-f", "1,3"], "a,b,c\n"), "a,c\n");
        assert_eq!(ok("cut", &["-d,", "-f2-"], "a,b,c\n"), "b,c\n");
        assert_eq!(ok("cut", &["-c1-3"], "abcdef\n"), "abc\n");
        assert_eq!(ok("cut", &["-f2"], "a\tb\n"), "b\n");
        assert_eq!(run_with("cut", &["-f0"], "").2, 2);
        assert_eq!(ok("tr", &["a-z", "A-Z"], "abc\n"), "ABC\n");
        assert_eq!(ok("tr", &["-d", "\\n"], "a\nb\n"), "ab");
        assert_eq!(ok("tr", &["-d", "\""], "\"x\"\n"), "x\n");
        assert_eq!(ok("tr", &["-s", " "], "a   b\n"), "a b\n");
        assert_eq!(ok("tr", &[",", "\\n"], "a,b\n"), "a\nb\n");
        assert_eq!(ok("tr", &["[:lower:]", "[:upper:]"], "abc\n"), "ABC\n");
        assert_eq!(ok("tr", &["-cd", "0-9\\n"], "a1b2\n"), "12\n");
    }

    #[test]
    fn sort_and_uniq() {
        assert_eq!(ok("sort", &[], "b\na\nc\n"), "a\nb\nc\n");
        assert_eq!(ok("sort", &["-r"], "b\na\nc\n"), "c\nb\na\n");
        assert_eq!(ok("sort", &["-n"], "10\n9\n100\n"), "9\n10\n100\n");
        assert_eq!(ok("sort", &["-rn"], "10\n9\n100\n"), "100\n10\n9\n");
        assert_eq!(ok("sort", &["-u"], "b\na\nb\n"), "a\nb\n");
        assert_eq!(ok("sort", &["-t,", "-k2"], "x,b\ny,a\n"), "y,a\nx,b\n");
        assert_eq!(
            ok("sort", &["-t", ",", "-k2,2n"], "x,10\ny,9\n"),
            "y,9\nx,10\n"
        );
        assert_eq!(ok("sort", &["-k2"], "x b\ny a\n"), "y a\nx b\n");
        assert_eq!(ok("sort", &["-f"], "b\nA\nc\n"), "A\nb\nc\n");
        assert_eq!(ok("sort", &["f.txt"], ""), "a\nb\nc\n");
        assert_eq!(ok("uniq", &[], "a\na\nb\na\n"), "a\nb\na\n");
        assert_eq!(ok("uniq", &["-c"], "a\na\nb\n"), "      2 a\n      1 b\n");
        assert_eq!(ok("uniq", &["-d"], "a\na\nb\n"), "a\n");
        assert_eq!(ok("uniq", &["-u"], "a\na\nb\n"), "b\n");
    }

    #[test]
    fn sed_scripts() {
        assert_eq!(ok("sed", &["s/a/b/"], "aa\n"), "ba\n");
        assert_eq!(ok("sed", &["s/a/b/g"], "aa\n"), "bb\n");
        assert_eq!(ok("sed", &["s|/tmp|/var|"], "/tmp/x\n"), "/var/x\n");
        assert_eq!(ok("sed", &["-E", "s/(a+)(b)/\\2\\1/"], "aab\n"), "baa\n");
        assert_eq!(ok("sed", &["s/\\(a\\)b/[\\1]/"], "ab\n"), "[a]\n");
        assert_eq!(ok("sed", &["s/a/[&]/"], "a\n"), "[a]\n");
        assert_eq!(ok("sed", &["s/A/x/I"], "a\n"), "x\n");
        assert_eq!(ok("sed", &["-n", "2p"], "a\nb\nc\n"), "b\n");
        assert_eq!(ok("sed", &["-n", "2,3p"], "a\nb\nc\nd\n"), "b\nc\n");
        assert_eq!(ok("sed", &["1d"], "a\nb\n"), "b\n");
        assert_eq!(ok("sed", &["$d"], "a\nb\n"), "a\n");
        assert_eq!(ok("sed", &["/b/d"], "a\nb\nc\n"), "a\nc\n");
        assert_eq!(ok("sed", &["2q"], "a\nb\nc\n"), "a\nb\n");
        assert_eq!(ok("sed", &["-e", "s/a/1/", "-e", "s/b/2/"], "ab\n"), "12\n");
        assert_eq!(ok("sed", &["s/a/1/;s/b/2/"], "ab\n"), "12\n");
        assert_eq!(ok("sed", &["-n", "/b/,/c/p"], "a\nb\nc\nd\n"), "b\nc\n");
        assert_eq!(ok("sed", &["s/$/!/"], "a\n"), "a!\n");
        assert_eq!(ok("sed", &["s/a/$1/"], "a\n"), "$1\n");
        let (_, err, status) = run_with("sed", &["y/a/b/"], "");
        assert_eq!(status, 2);
        assert!(err.contains("not supported"), "{err}");
    }

    #[test]
    fn small_tools() {
        assert_eq!(ok("seq", &["3"], ""), "1\n2\n3\n");
        assert_eq!(ok("seq", &["2", "4"], ""), "2\n3\n4\n");
        assert_eq!(ok("seq", &["1", "2", "5"], ""), "1\n3\n5\n");
        assert_eq!(ok("seq", &["3", "-1", "1"], ""), "3\n2\n1\n");
        assert_eq!(ok("seq", &["-s", ",", "3"], ""), "1,2,3\n");
        assert_eq!(ok("tac", &[], "a\nb\n"), "b\na\n");
        assert_eq!(ok("rev", &[], "abc\n"), "cba\n");
        assert_eq!(ok("paste", &["-sd,"], "a\nb\nc\n"), "a,b,c\n");
        assert_eq!(ok("base64", &[], "hi\n"), "aGkK\n");
        assert_eq!(ok("base64", &["-d"], "aGkK\n"), "hi\n");
        assert_eq!(ok("basename", &["/tmp/x.csv", ".csv"], ""), "x\n");
        assert_eq!(ok("dirname", &["/tmp/x.csv"], ""), "/tmp\n");
        assert_eq!(ok("cat", &["f.txt", "-"], "z\n"), "a\nb\nc\nz\n");
        assert_eq!(
            ok("cat", &["-n", "f.txt"], ""),
            "     1\ta\n     2\tb\n     3\tc\n"
        );
        assert!(ok("sha256sum", &[], "").starts_with("e3b0c442"));
        assert_eq!(ok("grep", &["--help"], "").lines().count(), 1);
    }

    #[test]
    fn tests() {
        let t = |args: &[&str]| run_with("test", args, "").2;
        assert_eq!(t(&["a", "=", "a"]), 0);
        assert_eq!(t(&["a", "!=", "a"]), 1);
        assert_eq!(t(&["-z", ""]), 0);
        assert_eq!(t(&["-n", ""]), 1);
        assert_eq!(t(&["3", "-gt", "2"]), 0);
        assert_eq!(t(&["3", "-lt", "2"]), 1);
        assert_eq!(t(&["x", "-eq", "2"]), 2);
        assert_eq!(t(&["-f", "f.txt"]), 0);
        assert_eq!(t(&["-f", "nope"]), 1);
        assert_eq!(t(&["-s", "f.txt"]), 0);
        assert_eq!(t(&["!", "-f", "nope"]), 0);
        assert_eq!(t(&["a", "=", "a", "-a", "b", "=", "c"]), 1);
        assert_eq!(t(&["a", "=", "a", "-o", "b", "=", "c"]), 0);
        assert_eq!(t(&["text"]), 0);
        assert_eq!(t(&[]), 2);
        assert_eq!(run_with("[", &["a", "=", "a", "]"], "").2, 0);
        assert_eq!(run_with("[", &["a", "=", "a"], "").2, 2);
    }

    #[test]
    fn dates() {
        // 1_780_000_000 is 2026-05-28T20:26:40Z, a Thursday.
        assert_eq!(ok("date", &["+%Y-%m-%d"], ""), "2026-05-28\n");
        assert_eq!(ok("date", &["-u", "+%FT%TZ"], ""), "2026-05-28T20:26:40Z\n");
        assert_eq!(ok("date", &["+%s"], ""), "1780000000\n");
        assert_eq!(ok("date", &["+%A %j"], ""), "Thursday 148\n");
        assert_eq!(ok("date", &[], ""), "Thu May 28 20:26:40 UTC 2026\n");
        assert_eq!(ok("date", &["-d", "2026-01-31", "+%s"], ""), "1769817600\n");
        assert_eq!(
            ok("date", &["-d", "2026-01-31 +7 days", "+%F"], ""),
            "2026-02-07\n"
        );
        assert_eq!(
            ok("date", &["-d", "2026-01-31 - 1 month", "+%F"], ""),
            "2025-12-31\n"
        );
        assert_eq!(
            ok("date", &["-d", "@0", "+%F %T"], ""),
            "1970-01-01 00:00:00\n"
        );
        assert_eq!(
            ok("date", &["-d", "2 weeks ago", "+%F"], ""),
            "2026-05-14\n"
        );
        assert_eq!(
            ok("date", &["-d", "2026-03-01T10:30:00Z", "+%H:%M"], ""),
            "10:30\n"
        );
        assert_eq!(ok("date", &["-d", "tomorrow", "+%F"], ""), "2026-05-29\n");
        assert_eq!(run_with("date", &["-d", "someday"], "").2, 2);
    }

    #[test]
    fn scratch_files() {
        assert_eq!(ok("ls", &[], ""), "f.txt\n");
        assert_eq!(ok("ls", &["-l"], ""), "       6 f.txt\n");
        assert_eq!(run_with("ls", &["/nope"], "").2, 2);
        assert_eq!(run_with("rm", &["nope"], "").2, 1);
        assert_eq!(run_with("rm", &["-f", "nope"], "").2, 0);
    }
}
