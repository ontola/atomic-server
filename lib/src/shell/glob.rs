//! Shell patterns: `*`, `?`, `[a-z]`, `[!x]` and a backslash to take the next
//! character literally. Used for `case`, `[[ x == p ]]`, `${x#p}` and for
//! matching scratch file names.

// Numbers here come from the script: nothing may wrap or panic.
#![deny(clippy::arithmetic_side_effects)]

use super::pattern::Matcher;
use super::Clock;

enum Token {
    Star,
    Any,
    Char(char),
    Class {
        negate: bool,
        ranges: Vec<(char, char)>,
    },
}

fn tokens(pattern: &str) -> Vec<Token> {
    let chars: Vec<char> = pattern.chars().collect();
    let closes = if chars.contains(&'[') {
        class_closes(&chars)
    } else {
        Vec::new()
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' => {
                if !matches!(out.last(), Some(Token::Star)) {
                    out.push(Token::Star);
                }
            }
            '?' => out.push(Token::Any),
            '\\' if i.saturating_add(1) < chars.len() => {
                i = i.saturating_add(1);
                out.push(Token::Char(chars[i]));
            }
            '[' => match class(&chars, i, &closes) {
                Some((token, next)) => {
                    out.push(token);
                    i = next;
                    continue;
                }
                None => out.push(Token::Char('[')),
            },
            c => out.push(Token::Char(c)),
        }
        i = i.saturating_add(1);
    }
    out
}

/// Whether the character at `i` of a bracket expression starts a range
/// (`a-z`): then the next member is three characters on, not one.
fn starts_range(chars: &[char], i: usize) -> bool {
    chars.get(i.saturating_add(1)) == Some(&'-')
        && chars.get(i.saturating_add(2)).is_some_and(|c| *c != ']')
}

/// For every index of a pattern, whether a bracket expression that is
/// being read there (past its first member) finds its `]`. Worked out once,
/// from the back, so that a pattern of `[[[[...` is not read to its end
/// again for every `[`. It steps as [`class`] does.
fn class_closes(chars: &[char]) -> Vec<bool> {
    let len = chars.len();
    let at = |list: &[bool], i: usize| list.get(i).copied().unwrap_or(false);
    // The first `:]` at or after an index.
    let mut named_end: Vec<Option<usize>> = vec![None; len.saturating_add(1)];
    let mut closes = vec![false; len.saturating_add(1)];
    for i in (0..len).rev() {
        let after = i.saturating_add(1);
        named_end[i] = if chars[i] == ':' && chars.get(after) == Some(&']') {
            Some(i)
        } else {
            named_end[after]
        };
        closes[i] = if chars[i] == ']' {
            true
        } else if chars[i] == '[' && chars.get(after) == Some(&':') {
            match named_end.get(i.saturating_add(2)).copied().flatten() {
                Some(end) => at(&closes, end.saturating_add(2)),
                None => false,
            }
        } else if starts_range(chars, i) {
            at(&closes, i.saturating_add(3))
        } else {
            closes[after]
        };
    }
    closes
}

/// A bracket expression starting at `start`; `None` when it never closes.
/// `closes` is [`class_closes`] of the same pattern.
fn class(chars: &[char], start: usize, closes: &[bool]) -> Option<(Token, usize)> {
    let mut i = start.saturating_add(1);
    let negate = matches!(chars.get(i), Some('!' | '^'));
    if negate {
        i = i.saturating_add(1);
    }
    let mut ranges = Vec::new();
    let first = i;
    // Known before anything is read: a `]` in the first place is a member.
    let after_first = match chars.get(first) {
        Some(']') if starts_range(chars, first) => first.saturating_add(3),
        Some(']') => first.saturating_add(1),
        _ => first,
    };
    if !closes.get(after_first).copied().unwrap_or(false) {
        return None;
    }
    loop {
        let c = *chars.get(i)?;
        if c == ']' && i > first {
            return Some((Token::Class { negate, ranges }, i.saturating_add(1)));
        }
        if c == '[' && chars.get(i.saturating_add(1)) == Some(&':') {
            let end = (i.saturating_add(2)..chars.len())
                .find(|&j| chars[j] == ':' && chars.get(j.saturating_add(1)) == Some(&']'))?;
            let name: String = chars[i.saturating_add(2)..end].iter().collect();
            ranges.extend(named_class(&name));
            i = end.saturating_add(2);
            continue;
        }
        if starts_range(chars, i) {
            ranges.push((c, chars[i.saturating_add(2)]));
            i = i.saturating_add(3);
        } else {
            ranges.push((c, c));
            i = i.saturating_add(1);
        }
    }
}

fn named_class(name: &str) -> Vec<(char, char)> {
    match name {
        "digit" => vec![('0', '9')],
        "lower" => vec![('a', 'z')],
        "upper" => vec![('A', 'Z')],
        "alpha" => vec![('a', 'z'), ('A', 'Z')],
        "alnum" => vec![('a', 'z'), ('A', 'Z'), ('0', '9')],
        "space" => vec![(' ', ' '), ('\t', '\r')],
        "punct" => vec![('!', '/'), (':', '@'), ('[', '`'), ('{', '~')],
        _ => Vec::new(),
    }
}

/// The regular expression for a token sequence, or `None` when it can
/// match nothing (a class without members). `lazy` makes every `*` take as
/// little as it can.
fn source(tokens: &[Token], lazy: bool) -> Option<String> {
    use std::fmt::Write as _;
    let mut out = String::new();
    for token in tokens {
        match token {
            Token::Star => out.push_str(if lazy { "(?s:.)*?" } else { "(?s:.)*" }),
            Token::Any => out.push_str("(?s:.)"),
            Token::Char(c) => {
                let _ = write!(out, "\\u{{{:x}}}", u32::from(*c));
            }
            Token::Class { negate, ranges } => {
                let valid: Vec<&(char, char)> = ranges.iter().filter(|(a, b)| a <= b).collect();
                if valid.is_empty() {
                    if !*negate {
                        return None;
                    }
                    out.push_str("(?s:.)");
                    continue;
                }
                out.push('[');
                if *negate {
                    out.push('^');
                }
                for (a, b) in valid {
                    let _ = write!(out, "\\u{{{:x}}}-\\u{{{:x}}}", u32::from(*a), u32::from(*b));
                }
                out.push(']');
            }
        }
    }
    Some(out)
}

/// Refuses a pattern that is too long to compile, before it is read: as a
/// regular expression it is several times its own size.
fn sized(pattern: &str) -> Result<(), String> {
    let most = super::pattern::MAX_PATTERN_BYTES;
    if pattern.len() > most {
        return Err(format!(
            "the pattern is {} bytes; the most is {most}",
            pattern.len()
        ));
    }
    Ok(())
}

/// Whether the whole of `text` matches `pattern`. An error when the
/// pattern is too heavy for the text (see [`super::pattern`]).
pub fn matches(pattern: &str, text: &str) -> Result<bool, String> {
    if !has_special(pattern) {
        return Ok(unescape(pattern) == text);
    }
    match whole(pattern)? {
        Some(matcher) => matcher.is_match(text),
        None => Ok(false),
    }
}

/// The pattern compiled to match a whole text, for matching many texts
/// against it. `None` when it can match nothing.
pub fn whole(pattern: &str) -> Result<Option<Matcher>, String> {
    sized(pattern)?;
    let Some(source) = source(&tokens(pattern), false) else {
        return Ok(None);
    };
    Matcher::new(&format!("\\A(?:{source})\\z"), false).map(Some)
}

/// `text` without the part at its start (or its end, for `suffix`) that
/// matches `pattern`: the longest such part, or the shortest. `${x#p}`,
/// `${x##p}`, `${x%p}`, `${x%%p}`. One search, linear in the text.
pub fn trim<'t>(
    pattern: &str,
    text: &'t str,
    suffix: bool,
    longest: bool,
) -> Result<&'t str, String> {
    sized(pattern)?;
    let mut tokens = tokens(pattern);
    if suffix {
        // The end of the text is the start of the text read backwards.
        tokens.reverse();
    }
    let Some(source) = source(&tokens, !longest) else {
        return Ok(text);
    };
    let matcher = Matcher::new(&format!("\\A(?:{source})"), false)?;
    if !suffix {
        let cut = matcher.find_at(text, 0)?.map_or(0, |(_, end)| end);
        return Ok(text.get(cut..).unwrap_or(text));
    }
    let backwards: String = text.chars().rev().collect();
    let cut = matcher.find_at(&backwards, 0)?.map_or(0, |(_, end)| end);
    Ok(text.get(..text.len().saturating_sub(cut)).unwrap_or(text))
}

/// `text` with the first part that matches `pattern` (or every part, for
/// `all`) replaced by `with`: `${x/p/with}`, `${x//p/with}`. A match is the
/// longest at the leftmost place, and never empty. An error when the result
/// would be longer than `limit`, or when the script's time is up.
pub fn replace(
    pattern: &str,
    text: &str,
    with: &str,
    all: bool,
    limit: usize,
    clock: &Clock,
) -> Result<String, String> {
    sized(pattern)?;
    let Some(source) = source(&tokens(pattern), false) else {
        return Ok(text.to_string());
    };
    let matcher = Matcher::new(&source, false)?;
    let mut out = String::new();
    let mut copied = 0usize;
    matcher.each(text, clock, |captures| {
        let Some(whole) = captures.get(0) else {
            return Ok(false);
        };
        if whole.start() == whole.end() {
            return Ok(true);
        }
        let between = text.get(copied..whole.start()).unwrap_or_default();
        let size = out
            .len()
            .saturating_add(between.len())
            .saturating_add(with.len());
        if size > limit {
            return Err(format!("the result would hold more than {limit} bytes"));
        }
        out.push_str(between);
        out.push_str(with);
        copied = whole.end();
        Ok(all)
    })?;
    let rest = text.get(copied..).unwrap_or_default();
    if out.len().saturating_add(rest.len()) > limit {
        return Err(format!("the result would hold more than {limit} bytes"));
    }
    out.push_str(rest);
    Ok(out)
}

/// Whether a pattern has anything but literal characters.
pub fn has_special(pattern: &str) -> bool {
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                chars.next();
            }
            '*' | '?' | '[' => return true,
            _ => {}
        }
    }
    false
}

/// `text` with every pattern character escaped.
pub fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// A pattern without its escapes: the text it matches when it has no specials.
pub fn unescape(pattern: &str) -> String {
    let mut out = String::new();
    let mut chars = pattern.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(c);
        }
    }
    out
}

#[cfg(test)]
#[allow(clippy::arithmetic_side_effects)]
mod tests {
    use super::*;

    fn matches(pattern: &str, text: &str) -> bool {
        super::matches(pattern, text).unwrap()
    }

    #[test]
    fn patterns() {
        assert!(matches("*.csv", "invoices.csv"));
        assert!(!matches("*.csv", "invoices.json"));
        assert!(matches("a?c", "abc"));
        assert!(!matches("a?c", "ac"));
        assert!(matches("[a-c]x", "bx"));
        assert!(!matches("[!a-c]x", "bx"));
        assert!(matches("[[:digit:]]*", "9 lives"));
        assert!(matches("INV-*-0[0-9]", "INV-2026-03"));
        assert!(matches(r"a\*b", "a*b"));
        assert!(!matches(r"a\*b", "axb"));
        assert!(matches("*", ""));
        assert!(matches("*", "two\nlines"));
        assert!(matches("a*b*c", "a123b456c"));
        assert!(!matches("a*b*c", "a123b456"));
        assert!(matches("[", "["));
        assert!(matches("?é.[^x]", "üé.y"));
        assert!(!matches("[z-a]", "m"));
        assert!(matches("[!z-a]", "m"));
        assert!(matches("a.b+(c)|{d}^$", "a.b+(c)|{d}^$"));
        assert!(matches("[]x]*[.-]", "]--"));
    }

    #[test]
    fn escaping() {
        assert!(has_special("a*"));
        assert!(!has_special(r"a\*"));
        assert_eq!(unescape(&escape("a*[b]")), "a*[b]");
        assert!(matches(&escape("a*[b]"), "a*[b]"));
    }

    #[test]
    fn trims() {
        let trim = |pattern, text, suffix, longest| {
            super::trim(pattern, text, suffix, longest)
                .unwrap()
                .to_string()
        };
        assert_eq!(trim("*/", "a/b/c.txt", false, false), "b/c.txt");
        assert_eq!(trim("*/", "a/b/c.txt", false, true), "c.txt");
        assert_eq!(trim(".*", "a.b.c", true, false), "a.b");
        assert_eq!(trim(".*", "a.b.c", true, true), "a");
        assert_eq!(trim("x*", "a.b.c", false, true), "a.b.c");
        assert_eq!(trim("*", "abc", false, false), "abc");
        assert_eq!(trim("*", "abc", true, true), "");
        assert_eq!(trim("?é", "üéüé", true, false), "üé");
        assert_eq!(trim("a*b*", "aXbYbZ", false, false), "YbZ");
        assert_eq!(trim("*b*a", "ZbYbXa", true, false), "ZbY");
        assert_eq!(trim("[z-a]", "abc", false, false), "abc");
    }

    #[test]
    fn replaces() {
        let replace = |pattern, text, with, all| {
            super::replace(pattern, text, with, all, 1000, &Clock::unlimited()).unwrap()
        };
        assert_eq!(replace("b*", "abcabc", "X", false), "aX");
        assert_eq!(replace("?", "abc", "X", true), "XXX");
        assert_eq!(replace("[0-9]", "a1b22", "", true), "ab");
        assert_eq!(replace("b", "abcabc", "é", true), "aécaéc");
        assert_eq!(replace("*", "", "X", true), "");
        assert_eq!(replace("a*c", "abcabc", "-", true), "-");
        assert!(super::replace("?", "abc", "long", true, 5, &Clock::unlimited()).is_err());
    }

    /// `class` as it was before it knew where a bracket expression ends:
    /// it reads on until it finds out.
    fn class_by_scanning(chars: &[char], start: usize) -> Option<(Token, usize)> {
        let mut i = start + 1;
        let negate = matches!(chars.get(i), Some('!' | '^'));
        if negate {
            i += 1;
        }
        let mut ranges = Vec::new();
        let first = i;
        loop {
            let c = *chars.get(i)?;
            if c == ']' && i > first {
                return Some((Token::Class { negate, ranges }, i + 1));
            }
            if c == '[' && chars.get(i + 1) == Some(&':') {
                let end = (i + 2..chars.len())
                    .find(|&j| chars[j] == ':' && chars.get(j + 1) == Some(&']'))?;
                let name: String = chars[i + 2..end].iter().collect();
                ranges.extend(named_class(&name));
                i = end + 2;
                continue;
            }
            if chars.get(i + 1) == Some(&'-') && chars.get(i + 2).is_some_and(|c| *c != ']') {
                ranges.push((c, chars[i + 2]));
                i += 3;
            } else {
                ranges.push((c, c));
                i += 1;
            }
        }
    }

    /// Where every `[` of a pattern ends, read the slow way.
    fn classes_by_scanning(pattern: &str) -> Vec<Option<usize>> {
        let chars: Vec<char> = pattern.chars().collect();
        (0..chars.len())
            .filter(|i| chars[*i] == '[')
            .map(|i| class_by_scanning(&chars, i).map(|(_, next)| next))
            .collect()
    }

    fn classes(pattern: &str) -> Vec<Option<usize>> {
        let chars: Vec<char> = pattern.chars().collect();
        let closes = class_closes(&chars);
        (0..chars.len())
            .filter(|i| chars[*i] == '[')
            .map(|i| class(&chars, i, &closes).map(|(_, next)| next))
            .collect()
    }

    /// A bracket expression is found without reading the pattern to its
    /// end for every `[`. It has to end where the slow reading said.
    #[test]
    fn classes_are_found_at_once_and_in_the_same_place() {
        let alphabet = ['[', ']', '!', '^', ':', '-', 'a', 'b', '\\'];
        let mut checked = 0usize;
        for length in 0..=6usize {
            let mut digits = vec![0usize; length];
            loop {
                let pattern: String = digits.iter().map(|d| alphabet[*d]).collect();
                assert_eq!(
                    classes(&pattern),
                    classes_by_scanning(&pattern),
                    "{pattern}"
                );
                checked += 1;
                let Some(at) = digits.iter().position(|d| d + 1 < alphabet.len()) else {
                    break;
                };
                digits[at] += 1;
                digits[..at].iter_mut().for_each(|d| *d = 0);
            }
        }
        assert!(checked > 500_000, "{checked}");
        let mut seed = 11u64;
        for _ in 0..2_000 {
            let pattern: String = (0..60)
                .map(|_| {
                    seed = seed
                        .wrapping_mul(6_364_136_223_846_793_005)
                        .wrapping_add(1_442_695_040_888_963_407);
                    alphabet[(seed >> 33) as usize % alphabet.len()]
                })
                .collect();
            assert_eq!(
                classes(&pattern),
                classes_by_scanning(&pattern),
                "{pattern}"
            );
        }
        // As long as a pattern may be, and made to be read again and again.
        let started = std::time::Instant::now();
        for unit in ["[", "[[:", "[a-", "[!", "[]"] {
            let pattern = unit.repeat(crate::shell::pattern::MAX_PATTERN_BYTES / unit.len());
            for tail in ["", "]", ":]", "[:x:]"] {
                let _ = super::matches(&format!("{pattern}{tail}"), "a");
            }
        }
        assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());
    }
}
