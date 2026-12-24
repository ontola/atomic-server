//! What a person can type in a search: words (all must match), `"exact
//! words in a row"`, `-word` or `-"some words"` to leave out, and `OR`
//! between alternatives. Anything else is just words, so no query is invalid.

use super::tokenize;

#[derive(Debug, Default, PartialEq)]
pub struct ParsedQuery {
    /// The alternatives around `OR`; one is enough.
    pub any_of: Vec<Words>,
    /// Left out: a document with any of these, each the words in a row.
    pub none: Vec<Vec<String>>,
}

/// Words that must all be in the document.
#[derive(Debug, Default, PartialEq)]
pub struct Words {
    /// Every word, those of `exact` included.
    pub tokens: Vec<String>,
    /// Quoted: spelled exactly like this and in a row.
    pub exact: Vec<Vec<String>>,
}

pub fn parse(query: &str) -> ParsedQuery {
    let mut any_of = vec![Words::default()];
    let mut none = Vec::new();
    let mut rest = query.trim_start();
    while !rest.is_empty() {
        let (leave_out, term) = match rest.strip_prefix('-') {
            Some(term) if !term.starts_with(char::is_whitespace) => (true, term),
            _ => (false, rest),
        };
        // A quote that is not closed (yet) is no quote.
        let quoted = term.strip_prefix('"').and_then(|t| t.split_once('"'));
        let (text, next) = quoted.unwrap_or_else(|| {
            let end = term.find(char::is_whitespace).unwrap_or(term.len());
            term.split_at(end)
        });
        rest = next.trim_start();

        if text == "OR" && quoted.is_none() && !leave_out {
            any_of.push(Words::default());
            continue;
        }
        let tokens = tokenize(text);
        if tokens.is_empty() {
            continue;
        }
        if leave_out {
            none.push(tokens);
            continue;
        }
        if let Some(words) = any_of.last_mut() {
            if quoted.is_some() {
                words.exact.push(tokens.clone());
            }
            words.tokens.extend(tokens);
        }
    }
    any_of.retain(|words| !words.tokens.is_empty());
    ParsedQuery { any_of, none }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(tokens: &[&str]) -> Vec<String> {
        tokens.iter().map(|t| t.to_string()).collect()
    }

    #[test]
    fn plain_words_are_only_tokenized() {
        for q in ["Heating note-42", "e-mail (new)", "a - b", "it's 5\" wide"] {
            let parsed = parse(q);
            assert_eq!(parsed.any_of.len(), 1, "{q}");
            assert_eq!(parsed.any_of[0].tokens, tokenize(q), "{q}");
            assert!(parsed.any_of[0].exact.is_empty() && parsed.none.is_empty());
        }
    }

    #[test]
    fn reads_quotes_exclusions_and_alternatives() {
        let parsed = parse(r#"plan "Heating network" -draft OR budget -"old version""#);
        assert_eq!(parsed.any_of.len(), 2);
        assert_eq!(
            parsed.any_of[0].tokens,
            words(&["plan", "heating", "network"])
        );
        assert_eq!(parsed.any_of[0].exact, [words(&["heating", "network"])]);
        assert_eq!(parsed.any_of[1].tokens, words(&["budget"]));
        assert_eq!(parsed.none, [words(&["draft"]), words(&["old", "version"])]);
    }

    #[test]
    fn what_is_still_being_typed_is_harmless() {
        assert_eq!(parse("").any_of, []);
        assert_eq!(parse("plan OR ").any_of.len(), 1);
        assert_eq!(parse("plan -").any_of[0].tokens, words(&["plan"]));
        let open = parse(r#""heating net"#);
        assert_eq!(open.any_of[0].tokens, words(&["heating", "net"]));
        assert!(open.any_of[0].exact.is_empty());
        // Only the capitals are the operator.
        assert_eq!(parse("this or that").any_of.len(), 1);
        assert_eq!(parse(r#""OR""#).any_of[0].tokens, words(&["or"]));
    }
}
