//! Short refs: `atomic:us_FswwqxZ` for the subject that starts with it, as
//! git takes the start of a commit's hash. A subject is about 96 characters,
//! so a listing in full is mostly ids.
//!
//! The browser's assistant uses `#us_FswwqxZ`, but in bash a word that starts
//! with `#` is a comment. This form is an ordinary word: it survives a
//! variable without quotes, a pipe, `xargs` and `jq`, and is replaced where a
//! verb gets its arguments, so what is stored is always the whole subject.

use serde_json::Value;

use super::Backend;
use crate::errors::AtomicResult;

/// How many characters of the id a listing prints: 60 bits.
pub(super) const PRINTED: usize = 10;
/// The fewest that are looked up.
const SHORTEST: usize = 8;
/// A whole id is 86 characters.
const LONGEST: usize = 80;
const SCHEMES: [&str; 2] = ["atomic:", "did:ad:"];

fn is_id(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// The short ref of a whole subject, `None` for one that is not a resource's
/// own id (an agent, a property, a URL).
pub(super) fn short_ref(subject: &str) -> Option<String> {
    let body = SCHEMES.iter().find_map(|s| subject.strip_prefix(s))?;
    (body.len() > LONGEST && body.chars().all(is_id))
        .then(|| format!("atomic:{}", &body[..PRINTED]))
}

/// Makes the `@id` of a printed row short (and that of the task a subtask is
/// of), when the backend prints short refs.
pub(super) async fn shorten<B: Backend>(b: &B, row: &mut Value) {
    for key in ["@id", "subtaskOf"] {
        if let Some(subject) = row[key].as_str().map(str::to_string) {
            row[key] = Value::String(b.short(&subject).await);
        }
    }
}

/// `text` with every short ref in it written out by `resolve`: `Ok(None)`
/// says that nothing the agent may read starts with it. That is an error
/// where the ref is the whole value (an argument, what follows `prop=`, a
/// JSON string), and left as it is in the middle of a sentence.
pub(super) async fn expand<F, Fut>(text: &str, resolve: F) -> AtomicResult<String>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = AtomicResult<Option<String>>>,
{
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((at, scheme)) = SCHEMES
        .iter()
        .filter_map(|scheme| rest.find(scheme).map(|at| (at, *scheme)))
        .min()
    {
        let (head, tail) = rest.split_at(at);
        out.push_str(head);
        let mut last = out.chars().rev();
        // In JSON text a line break before a ref is written `\n`.
        let before = last
            .next()
            .filter(|c| !(matches!(c, 'n' | 't' | 'r') && last.next() == Some('\\')));
        let body: String = tail[scheme.len()..]
            .chars()
            .take_while(|c| is_id(*c))
            .collect();
        let end = scheme.len() + body.len();
        let after = tail[end..].chars().next();
        let is_ref = (SHORTEST..=LONGEST).contains(&body.len())
            && !before.is_some_and(|c| is_id(c) || c == ':')
            && after != Some(':');
        let given = &tail[..end];
        let found = match is_ref {
            true => resolve(format!("atomic:{body}")).await?,
            false => None,
        };
        match found {
            Some(subject) => out.push_str(&subject),
            None => {
                let quoted = before == Some('"') && after == Some('"');
                let whole = after.is_none()
                    && match before {
                        None => out.is_empty(),
                        Some('=' | '<' | '>' | '~') => !out.contains(char::is_whitespace),
                        _ => false,
                    };
                if is_ref && (quoted || whole) {
                    return Err(format!(
                        "{given} was not found: nothing you can read has a subject that starts with it. List what is there with ls, search or query, or pass the whole subject."
                    )
                    .into());
                }
                out.push_str(given);
            }
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WHOLE: &str = "atomic:us_FswwqxZaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    async fn known(prefix: String) -> AtomicResult<Option<String>> {
        Ok(WHOLE.starts_with(&prefix).then(|| WHOLE.to_string()))
    }

    #[tokio::test]
    async fn a_ref_is_written_out_wherever_it_stands() {
        assert_eq!(short_ref(WHOLE).unwrap(), "atomic:us_FswwqxZ");
        assert_eq!(short_ref("atomic:agent:abc"), None);
        assert_eq!(short_ref("https://atomicdata.dev/classes/Folder"), None);
        for (text, expected) in [
            ("atomic:us_FswwqxZ", WHOLE.to_string()),
            ("did:ad:us_Fswwq", WHOLE.to_string()),
            ("parent=atomic:us_FswwqxZ", format!("parent={WHOLE}")),
            ("[\"atomic:us_FswwqxZ\"]", format!("[\"{WHOLE}\"]")),
            (
                "see atomic:us_FswwqxZ, please",
                format!("see {WHOLE}, please"),
            ),
            ("atomic:us_FswwqxZ#entry", format!("{WHOLE}#entry")),
            // Not a ref, or not one that is known.
            (WHOLE, WHOLE.to_string()),
            ("atomic:agent:us_FswwqxZ", "atomic:agent:us_FswwqxZ".into()),
            ("atomic:us_F", "atomic:us_F".into()),
            (
                "see atomic:something else",
                "see atomic:something else".into(),
            ),
            ("no refs here", "no refs here".into()),
            (
                r#"{"text":"see\natomic:us_FswwqxZ"}"#,
                format!(r#"{{"text":"see\n{WHOLE}"}}"#),
            ),
        ] {
            assert_eq!(expand(text, known).await.unwrap(), expected, "{text}");
        }
        for text in [
            "atomic:unknown_id",
            "parent=atomic:unknown_id",
            "{\"parent\":\"atomic:unknown_id\"}",
        ] {
            let error = expand(text, known).await.unwrap_err().to_string();
            assert!(error.contains("atomic:unknown_id was not found"), "{error}");
        }
    }
}
