//! Regular expressions with a cost that is known before they run.
//!
//! The `regex` crate matches in time linear in the text, times a factor that
//! grows with the compiled program: a pattern such as `(a|b)*a(a|b){20}c`
//! costs a thousand times what `abc` does, per byte. One search cannot be
//! interrupted, so a search is refused when text times program is more than
//! [`WORK`], and whoever searches more than once (every match in a line,
//! every line of a file) reads the [`Clock`] in between. That bounds how
//! far one command can run past the script's deadline: one search.

// Numbers here come from the script: nothing may wrap or panic.
#![deny(clippy::arithmetic_side_effects)]

use regex::{Captures, Regex, RegexBuilder};

use super::Clock;

/// Program sizes a pattern is tried at, in KiB. The first that compiles is
/// the pattern's weight; one that needs more than the last is refused.
///
/// The weight is taken with `\w`, `\d`, `.` and friends as ASCII. A Unicode
/// class is a large program (`\w` alone is some 50 KiB), but it is a
/// deterministic one: per class a search is in one of its states at a time,
/// as with the ASCII class. What makes a search slow is how many places of
/// the pattern are live at once, and the ASCII size counts those. A pattern
/// that only compiles as Unicode (`\p{L}`) is weighed as it is.
const WEIGHTS: [usize; 9] = [1, 2, 4, 8, 16, 32, 64, 128, 256];

/// What one search may cost: bytes of text times KiB of program. The worst
/// pattern measured needs about 100 ns per byte and KiB, so this is under a
/// second, and far less for ordinary patterns.
const WORK: usize = 4 << 20;

/// The largest program the real, Unicode pattern may compile to.
const MAX_PROGRAM_BYTES: usize = 2 << 20;

/// The longest pattern.
pub const MAX_PATTERN_BYTES: usize = 64 * 1024;

/// How a pattern reads, beyond the pattern itself.
#[derive(Clone, Copy, Default)]
pub struct Flags {
    pub ignore_case: bool,
    pub multi_line: bool,
    pub dot_matches_new_line: bool,
    pub swap_greed: bool,
    pub ignore_whitespace: bool,
}

/// A compiled pattern and what a search with it costs.
pub struct Matcher {
    regex: Regex,
    weight: usize,
}

impl Matcher {
    pub fn new(pattern: &str, ignore_case: bool) -> Result<Self, String> {
        Self::with(
            pattern,
            Flags {
                ignore_case,
                ..Flags::default()
            },
        )
    }

    pub fn with(pattern: &str, flags: Flags) -> Result<Self, String> {
        if pattern.len() > MAX_PATTERN_BYTES {
            return Err(format!(
                "the pattern is {} bytes; the most is {MAX_PATTERN_BYTES}",
                pattern.len()
            ));
        }
        let too_large = || {
            "the pattern is too large: fewer or smaller repetitions ({n}) and classes".to_string()
        };
        let build = |limit: usize| {
            RegexBuilder::new(pattern)
                .case_insensitive(flags.ignore_case)
                .multi_line(flags.multi_line)
                .dot_matches_new_line(flags.dot_matches_new_line)
                .swap_greed(flags.swap_greed)
                .ignore_whitespace(flags.ignore_whitespace)
                .size_limit(limit)
                .build()
        };
        let regex = match build(MAX_PROGRAM_BYTES) {
            Ok(regex) => regex,
            Err(regex::Error::CompiledTooBig(_)) => return Err(too_large()),
            Err(regex::Error::Syntax(message)) => {
                // The last line says what is wrong; the rest draws it.
                let why = message.lines().last().unwrap_or("it does not parse");
                return Err(format!(
                    "bad pattern: {}",
                    why.trim_start_matches("error: ")
                ));
            }
            Err(_) => return Err("bad pattern".into()),
        };
        let ascii = |limit: usize| {
            regex::bytes::RegexBuilder::new(pattern)
                .unicode(false)
                .case_insensitive(flags.ignore_case)
                .multi_line(flags.multi_line)
                .dot_matches_new_line(flags.dot_matches_new_line)
                .swap_greed(flags.swap_greed)
                .ignore_whitespace(flags.ignore_whitespace)
                .size_limit(limit)
                .build()
                .map(|_| ())
        };
        // Whether the pattern can be weighed as ASCII at all.
        let as_ascii = !matches!(ascii(MAX_PROGRAM_BYTES), Err(regex::Error::Syntax(_)));
        for weight in WEIGHTS {
            let limit = weight.saturating_mul(1024);
            let fits = match as_ascii {
                true => ascii(limit).is_ok(),
                false => build(limit).is_ok(),
            };
            if fits {
                return Ok(Self { regex, weight });
            }
        }
        Err(too_large())
    }

    /// The names of the groups, for whoever reports them.
    pub fn regex(&self) -> &Regex {
        &self.regex
    }

    /// Refuses a search over `bytes` of text that would take too long.
    fn fits(&self, bytes: usize) -> Result<(), String> {
        if bytes.saturating_mul(self.weight) > WORK {
            return Err(format!(
                "the pattern is too heavy for {bytes} bytes of text in one piece. Use a simpler pattern (fewer repetitions, classes and alternatives), or split the text into lines first."
            ));
        }
        Ok(())
    }

    /// Whether the script's time is up, asked before a search over `bytes`
    /// of text in a loop. The clock is read at once when this search is a
    /// long one, and every 64th time otherwise: 64 searches that each take
    /// the longest a search may take would be a minute, not a second.
    pub fn late(&self, bytes: usize, clock: &Clock) -> bool {
        if bytes.saturating_mul(self.weight) > WORK / 64 {
            clock.late_now()
        } else {
            clock.late()
        }
    }

    pub fn is_match(&self, text: &str) -> Result<bool, String> {
        self.fits(text.len())?;
        Ok(self.regex.is_match(text))
    }

    /// The first match at or after `start`, as byte offsets.
    pub fn find_at(&self, text: &str, start: usize) -> Result<Option<(usize, usize)>, String> {
        if start > text.len() {
            return Ok(None);
        }
        self.fits(text.len().saturating_sub(start))?;
        Ok(self
            .regex
            .find_at(text, start)
            .map(|found| (found.start(), found.end())))
    }

    /// Calls `each` with every match, left to right, none overlapping, until
    /// it returns `false`. The same matches `Regex::captures_iter` gives,
    /// but the clock is read before every search: a pattern that scans the
    /// rest of the text for every match is quadratic.
    pub fn each<'t>(
        &self,
        text: &'t str,
        clock: &Clock,
        mut each: impl FnMut(&Captures<'t>) -> Result<bool, String>,
    ) -> Result<(), String> {
        let mut at = 0usize;
        let mut last_end: Option<usize> = None;
        while at <= text.len() {
            if clock.late_now() {
                return Err(super::TIMED_OUT.into());
            }
            self.fits(text.len().saturating_sub(at))?;
            let Some(captures) = self.regex.captures_at(text, at) else {
                break;
            };
            let Some(whole) = captures.get(0) else {
                break;
            };
            if whole.start() == whole.end() && Some(whole.end()) == last_end {
                // An empty match right after a match: look one further.
                at = next_char(text, whole.end());
                continue;
            }
            last_end = Some(whole.end());
            at = whole.end();
            if !each(&captures)? {
                break;
            }
        }
        Ok(())
    }
}

/// The offset of the character after the one at `at`; past the end when
/// there is none.
pub fn next_char(text: &str, at: usize) -> usize {
    match text.get(at..).and_then(|rest| rest.chars().next()) {
        Some(c) => at.saturating_add(c.len_utf8()),
        None => text.len().saturating_add(1),
    }
}

#[cfg(test)]
#[allow(clippy::arithmetic_side_effects)]
mod tests {
    use super::*;

    fn weight(pattern: &str) -> usize {
        Matcher::new(pattern, false).map(|m| m.weight).unwrap_or(0)
    }

    #[test]
    fn ordinary_patterns_are_light() {
        for pattern in [
            "abc",
            "^foo.*bar$",
            "[0-9]+",
            "\"name\":\"[^\"]*\"",
            "foo|bar|baz",
            "\\w+@\\w+\\.com",
            "\\d{4}-\\d{2}-\\d{2}",
            "\\s+",
            "(?i)invoice",
            "https?://[^ ]+",
            "[[:alpha:]]+",
            "\\bword\\b",
            "(?s:.)*a(?s:.)*",
        ] {
            let weight = weight(pattern);
            println!("WEIGHT {weight} {pattern}");
            assert!((1..=4).contains(&weight), "{pattern}: {weight}");
        }
        assert_eq!(weight("(a{1000}){1000}{1000}"), 0);
    }

    #[test]
    fn every_match_is_found_once() {
        let all = |pattern: &str, text: &str| {
            let matcher = Matcher::new(pattern, false).unwrap();
            let mut found = Vec::new();
            matcher
                .each(text, &Clock::unlimited(), |captures| {
                    let whole = captures.get(0).unwrap();
                    found.push((whole.start(), whole.end()));
                    Ok(true)
                })
                .unwrap();
            let expected: Vec<(usize, usize)> = matcher
                .regex()
                .find_iter(text)
                .map(|m| (m.start(), m.end()))
                .collect();
            assert_eq!(found, expected, "{pattern} on {text}");
        };
        for pattern in ["a", "a*", "", "b|", "é?", "\\b", "x*y?", "(a)|(b)"] {
            for text in ["", "a", "aaa", "abab", "éaé", "xxyaxb", "b"] {
                all(pattern, text);
            }
        }
    }

    #[test]
    fn a_heavy_pattern_on_a_long_text_is_refused() {
        let matcher = Matcher::new("(a|b)*a(a|b){20}c", false).unwrap();
        assert!(matcher.is_match(&"ab".repeat(1000)).is_ok());
        assert!(matcher.is_match(&"ab".repeat(2_000_000)).is_err());
        // Unicode classes do not make a pattern heavy; many live places do.
        assert!(weight("\\p{L}+") > 1);
        assert!(weight("(\\w|\\d)*\\w{20}c") >= 4);
    }

    /// The promise of this module: one search costs at most about a second
    /// (several in an unoptimized build), whatever the pattern, because the
    /// text it may run on shrinks as the pattern gets heavier.
    #[test]
    fn the_longest_search_a_pattern_is_allowed_is_short() {
        let cases: Vec<(String, &str)> = vec![
            ("(a|b)*a(a|b){5}c".into(), "ab"),
            ("(a|b)*a(a|b){20}c".into(), "ab"),
            ("(a|b)*a(a|b){80}c".into(), "ab"),
            ("(a|b)*a(a|b){300}c".into(), "ab"),
            ("(a|b)*a(a|b){2000}c".into(), "ab"),
            ("(\\w|\\d)*\\w(\\w|\\d){12}é".into(), "a1"),
            ("(\\w|\\d)*\\w(\\w|\\d){12}é".into(), "éñ"),
            ("(\\pL|\\pN)*\\pL(\\pL|\\pN){3}!".into(), "éñ"),
            ("(é|è|ê|a)*é(é|è|ê|a){20}x".into(), "éa"),
            ("(.*)*(.*)*(.*)*x".into(), "ab"),
            ("(a*)*(a*)*(a*)*b".into(), "aa"),
            ("\\b(\\w+\\s*)+\\b\\d$".into(), "a "),
            ("(?i)(straße|strasse|STRASSE)*ß{30}x".into(), "ßs"),
            ("(a|b|c|d|e|f|g|h){1,60}z".into(), "abcdefgh"),
            ("((a{1,10}){1,10}){1,10}z".into(), "aa"),
            ("[^x]*x[^x]{50}y".into(), "ax"),
            (format!("{}z", "(a|ab)".repeat(200)), "ab"),
            (format!("{}z", "a?".repeat(500) + &"a".repeat(500)), "aa"),
        ];
        let mut slowest = (std::time::Duration::ZERO, String::new());
        for (pattern, unit) in cases {
            let Ok(matcher) = Matcher::new(&pattern, false) else {
                println!("SEARCH refused: {}", &pattern[..pattern.len().min(40)]);
                continue;
            };
            let bytes = WORK / matcher.weight;
            // The pattern's last character at the end of the text, so that
            // no shortcut can tell from afar that nothing matches.
            let last = pattern.trim_end_matches('$').chars().last().unwrap_or('x');
            let mut text = unit.repeat((bytes - 8) / unit.len());
            text.push(last);
            let pace = crate::shell::pace::Pace::start();
            let started = std::time::Instant::now();
            let found = matcher.is_match(&text).expect("it fits");
            let all = matcher.each(&text, &Clock::unlimited(), |_| Ok(false));
            let took = started.elapsed();
            println!(
                "SEARCH weight {} on {} bytes: {took:?} ({found}, {all:?}) {}",
                matcher.weight,
                text.len(),
                &pattern[..pattern.len().min(40)]
            );
            if took > slowest.0 {
                slowest = (took, pattern.clone());
            }
            // On a quiet machine; more by as much as this one is slower now.
            let quiet = if cfg!(debug_assertions) { 6_000 } else { 1_500 };
            let most = pace.allow(std::time::Duration::from_millis(quiet));
            assert!(took < most, "{pattern}: {took:?}, allowed {most:?}");
        }
        println!("SEARCH slowest {:?}: {}", slowest.0, slowest.1);
    }
}
