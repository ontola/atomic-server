//! Helper functions for dealing with URLs

use crate::errors::AtomicResult;
use url::Url;

/// Removes the path and query from a String, returns the base server URL
pub fn server_url(url: &str) -> AtomicResult<String> {
    let mut parsed: Url = Url::parse(url)?;

    match parsed.path_segments_mut() {
        Ok(mut path) => {
            path.clear();
        }
        Err(_) => return Err(format!("Url {} is not valid.", url).into()),
    }

    parsed.set_query(None);

    Ok(parsed.to_string())
}

/// Throws an error if the URL is not a valid URL
pub fn check_valid_url(url: &str) -> AtomicResult<()> {
    if url.starts_with("http")
        || crate::identifiers::is_atomic_identifier(url)
        || url.starts_with('/')
    {
        return Ok(());
    }
    if url.starts_with("internal:") {
        // internal:/ is always valid
        if url == "internal:/" {
            return Ok(());
        }
        // internal:/path is also valid
        if url.starts_with("internal:/") {
            return Ok(());
        }
    }
    Err(format!("Url does not start with http, did: or internal:/: {}", url).into())
}

pub fn check_valid_uri(uri: &str) -> AtomicResult<()> {
    url::Url::parse(uri).map_err(|e| format!("Invalid URI: {}. {}", uri, e))?;
    Ok(())
}

pub fn check_valid_json(json: &str) -> AtomicResult<()> {
    let _: serde_json::Value =
        serde_json::from_str(json).map_err(|e| format!("Invalid JSON: {}. {}", json, e))?;

    Ok(())
}

/// Returns the current timestamp in milliseconds since UNIX epoch
#[cfg(not(target_arch = "wasm32"))]
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("You're a time traveler")
        .as_millis() as i64
}

/// Returns the current timestamp in milliseconds since UNIX epoch (WASM version)
#[cfg(target_arch = "wasm32")]
pub fn now() -> i64 {
    js_sys::Date::now() as i64
}

/// Generates a relatively short random string of n length
pub fn random_string(n: usize) -> String {
    use rand::Rng;
    let random_string: String = rand::thread_rng()
        .sample_iter(&rand::distributions::Alphanumeric)
        .take(n)
        .map(char::from)
        .collect();
    random_string.to_lowercase()
}

pub fn check_timestamp_in_past(timestamp: i64, difference: i64) -> AtomicResult<()> {
    let now = crate::utils::now();
    if timestamp > now + difference {
        return Err(format!(
                "Commit CreatedAt timestamp must lie in the past. Check your clock. Timestamp now: {} CreatedAt is: {}",
                now, timestamp
            )
            .into());
    }
    Ok(())
}

/// Like [`check_timestamp_in_past`], but also rejects a timestamp older than
/// `max_age` milliseconds. Use it for anything that acts as a bearer proof
/// (an `AUTH` frame, a signed auth header): without an age bound a captured
/// proof stays valid forever, and "not in the future" is not a replay check.
pub fn check_timestamp_fresh(timestamp: i64, max_future: i64, max_age: i64) -> AtomicResult<()> {
    check_timestamp_in_past(timestamp, max_future)?;
    let now = crate::utils::now();
    if timestamp < now - max_age {
        return Err(format!(
            "Timestamp is too old ({} ms; max {} ms). Sign a fresh one. Timestamp now: {} signed at: {}",
            now - timestamp,
            max_age,
            now,
            timestamp
        )
        .into());
    }
    Ok(())
}

pub fn truncate_string(s: &str, max_len: usize) -> String {
    if s.len() <= max_len {
        return s.to_string();
    }

    let mut end = max_len;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    s[0..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Digit runs and `{placeholder}`s both become `#`.
    fn shape(text: &str) -> String {
        let mut out = String::new();
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            if c.is_ascii_digit() || (c == '-' && chars.peek().is_some_and(|n| n.is_ascii_digit()))
            {
                while chars.peek().is_some_and(|n| n.is_ascii_digit()) {
                    chars.next();
                }
                out.push('#');
            } else if c == '{' {
                for n in chars.by_ref() {
                    if n == '}' {
                        break;
                    }
                }
                out.push('#');
            } else {
                out.push(c);
            }
        }
        out
    }

    /// The browser learns the server's clock from these sentences
    /// (`learnServerClock` in `browser/lib/src/commit.ts`), so they are a
    /// protocol: a reworded refusal would leave a skewed device signed out.
    #[test]
    fn clock_refusals_match_the_shared_sentences() {
        let json = include_str!("../../browser/lib/src/clock_refusal_vectors.json");
        let vectors: serde_json::Value = serde_json::from_str(json).unwrap();
        let sentence = |name: &str| {
            vectors["refusals"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["name"] == name)
                .unwrap()["sentence"]
                .as_str()
                .unwrap()
                .to_string()
        };

        let future = check_timestamp_in_past(now() + 60_000, 10_000)
            .unwrap_err()
            .to_string();
        assert!(
            shape(&future).ends_with(&shape(&sentence("future"))),
            "{future}"
        );

        let stale = check_timestamp_fresh(now() - 600_000, 10_000, 300_000)
            .unwrap_err()
            .to_string();
        assert!(
            shape(&stale).ends_with(&shape(&sentence("tooOld"))),
            "{stale}"
        );
        assert!(check_timestamp_fresh(now(), 10_000, 300_000).is_ok());
    }
}
