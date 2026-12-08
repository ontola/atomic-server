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
            '[' => match class(&chars, i) {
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

/// A bracket expression starting at `start`; `None` when it never closes.
fn class(chars: &[char], start: usize) -> Option<(Token, usize)> {
    let mut i = start.saturating_add(1);
    let negate = matches!(chars.get(i), Some('!' | '^'));
    if negate {
        i = i.saturating_add(1);
    }
    let mut ranges = Vec::new();
    let first = i;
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
        if chars.get(i.saturating_add(1)) == Some(&'-')
            && chars.get(i.saturating_add(2)).is_some_and(|c| *c != ']')
        {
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
}
