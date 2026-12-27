//! Lowercase alphanumeric tokenizer. No stemming.

/// Characters of a word that count; the rest is left out, in documents and
/// queries alike. A document stores every part of its longer words next to the
/// whole word, so without this the index grows with the square of the length.
/// Longer than any id or hash.
const MAX_TOKEN_CHARS: usize = 256;

pub fn tokenize(text: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut length = 0;
    for c in text.chars() {
        if c.is_alphanumeric() {
            if length < MAX_TOKEN_CHARS {
                current.extend(c.to_lowercase());
            }
            length += 1;
        } else if !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
            length = 0;
        }
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_on_punctuation_and_lowercases() {
        assert_eq!(
            tokenize("Avocado Toast! (ripe)"),
            vec!["avocado", "toast", "ripe"]
        );
    }

    #[test]
    fn keeps_numbers() {
        assert_eq!(tokenize("note-42"), vec!["note", "42"]);
    }

    #[test]
    fn keeps_the_start_of_a_very_long_word() {
        let long = "é".repeat(MAX_TOKEN_CHARS + 10);
        assert_eq!(
            tokenize(&format!("before {long} after")),
            vec!["before", &"é".repeat(MAX_TOKEN_CHARS), "after"]
        );
    }
}
