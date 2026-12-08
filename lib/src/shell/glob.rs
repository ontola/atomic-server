//! Shell patterns: `*`, `?`, `[a-z]`, `[!x]` and a backslash to take the next
//! character literally. Used for `case`, `[[ x == p ]]`, `${x#p}` and for
//! matching scratch file names.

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
            '\\' if i + 1 < chars.len() => {
                i += 1;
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
        i += 1;
    }
    out
}

/// A bracket expression starting at `start`; `None` when it never closes.
fn class(chars: &[char], start: usize) -> Option<(Token, usize)> {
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

fn token_matches(token: &Token, c: char) -> bool {
    match token {
        Token::Any => true,
        Token::Char(x) => *x == c,
        Token::Class { negate, ranges } => {
            ranges.iter().any(|(a, b)| *a <= c && c <= *b) != *negate
        }
        Token::Star => true,
    }
}

/// Whether the whole of `text` matches `pattern`.
pub fn matches(pattern: &str, text: &str) -> bool {
    let tokens = tokens(pattern);
    let text: Vec<char> = text.chars().collect();
    let (mut p, mut t) = (0usize, 0usize);
    let mut star: Option<(usize, usize)> = None;
    while t < text.len() {
        if p < tokens.len() && matches!(tokens[p], Token::Star) {
            star = Some((p, t));
            p += 1;
        } else if p < tokens.len() && token_matches(&tokens[p], text[t]) {
            p += 1;
            t += 1;
        } else if let Some((star_p, star_t)) = star {
            p = star_p + 1;
            t = star_t + 1;
            star = Some((star_p, star_t + 1));
        } else {
            return false;
        }
    }
    while p < tokens.len() && matches!(tokens[p], Token::Star) {
        p += 1;
    }
    p == tokens.len()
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
mod tests {
    use super::*;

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
        assert!(matches("a*b*c", "a123b456c"));
        assert!(!matches("a*b*c", "a123b456"));
        assert!(matches("[", "["));
    }

    #[test]
    fn escaping() {
        assert!(has_special("a*"));
        assert!(!has_special(r"a\*"));
        assert_eq!(unescape(&escape("a*[b]")), "a*[b]");
        assert!(matches(&escape("a*[b]"), "a*[b]"));
    }
}
