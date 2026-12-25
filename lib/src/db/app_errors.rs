//! What went wrong in an app when somebody opened it.
//!
//! An app is a view that runs in a person's browser, so the one who has to
//! fix it never sees it fail. The browser tells the server that hosts the app
//! (`POST /app-errors` in `atomic-server`), which keeps the last ones here for
//! `app errors` over MCP. Host state, not commits: it is not the drive's data,
//! it is not synced, and it goes when the app is destroyed.

use serde::{Deserialize, Serialize};

use super::{Db, Tree};
use crate::{errors::AtomicResult, Subject};

/// Different errors kept per app; the one seen longest ago makes room.
pub const KEPT: usize = 50;
/// An error that did not come back for this long is forgotten.
pub const KEPT_MILLIS: i64 = 30 * 24 * 60 * 60 * 1000;
const MESSAGE_CHARS: usize = 1_000;
const STACK_CHARS: usize = 4_000;

/// One error, and how often it came.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppError {
    /// `load` (while opening), `runtime` (while using it) or `console` (the
    /// app logged it with `console.error`).
    pub phase: String,
    pub message: String,
    pub stack: Option<String>,
    /// Which source the app ran, as the server named it when it gave the
    /// browser the app's code.
    pub source: Option<String>,
    pub count: u32,
    pub first: i64,
    pub last: i64,
}

impl AppError {
    /// The same fault in the same source. The stack is not compared: one
    /// fault has a different one in each browser.
    fn same(&self, other: &AppError) -> bool {
        self.phase == other.phase && self.message == other.message && self.source == other.source
    }
}

/// Reading, changing and writing one app's list is one step.
static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// As resources are keyed, so the list goes when the app does.
fn key(app: &str) -> Vec<u8> {
    crate::identifiers::canonicalize_scheme(&Subject::from(app).pure_id()).into_bytes()
}

fn cut(text: String, most: usize) -> String {
    match text.char_indices().nth(most) {
        Some((at, _)) => format!("{}...", &text[..at]),
        None => text,
    }
}

impl Db {
    /// Adds errors to an app's list. One that is there already is counted.
    pub fn add_app_errors(&self, app: &str, errors: Vec<AppError>) -> AtomicResult<()> {
        let _changing = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
        let mut kept = self.app_errors(app)?;
        for mut error in errors {
            error.message = cut(error.message, MESSAGE_CHARS);
            error.stack = error.stack.map(|stack| cut(stack, STACK_CHARS));
            match kept.iter_mut().find(|known| known.same(&error)) {
                Some(known) => {
                    known.count = known.count.saturating_add(error.count);
                    known.last = known.last.max(error.last);
                    known.stack = error.stack.or(known.stack.take());
                }
                None => kept.push(error),
            }
        }
        kept.sort_by_key(|error| std::cmp::Reverse(error.last));
        kept.truncate(KEPT);
        self.kv
            .insert(Tree::AppErrors, &key(app), &serde_json::to_vec(&kept)?)?;
        Ok(())
    }

    /// An app's errors, the last one first. Holds what people did in the app,
    /// so show it only to an agent that may write the app.
    pub fn app_errors(&self, app: &str) -> AtomicResult<Vec<AppError>> {
        let Some(bytes) = self.kv.get(Tree::AppErrors, &key(app))? else {
            return Ok(Vec::new());
        };
        let mut errors: Vec<AppError> = serde_json::from_slice(&bytes)?;
        let since = crate::utils::now() - KEPT_MILLIS;
        errors.retain(|error| error.last >= since);
        Ok(errors)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error(message: &str, source: &str, at: i64) -> AppError {
        AppError {
            phase: "runtime".into(),
            message: message.into(),
            stack: Some("at view (app:1:2)".into()),
            source: Some(source.into()),
            count: 1,
            first: at,
            last: at,
        }
    }

    #[tokio::test]
    async fn errors_are_counted_bounded_and_forgotten() {
        let db = Db::init_temp("app_errors").await.unwrap();
        let app = "did:ad:app";
        let now = crate::utils::now();
        assert!(db.app_errors(app).unwrap().is_empty());

        db.add_app_errors(app, vec![error("a", "s1", now), error("a", "s1", now + 5)])
            .unwrap();
        // The same message from another source is another error.
        db.add_app_errors(app, vec![error("a", "s2", now + 1)])
            .unwrap();
        let kept = db.app_errors(app).unwrap();
        assert_eq!(kept.len(), 2);
        assert_eq!(
            (kept[0].count, kept[0].first, kept[0].last),
            (2, now, now + 5)
        );
        assert!(db.app_errors("did:ad:other").unwrap().is_empty());

        let many = (0..KEPT as i64 + 20)
            .map(|i| error(&format!("e{i}"), "s1", now + 100 + i))
            .collect();
        db.add_app_errors(app, many).unwrap();
        let kept = db.app_errors(app).unwrap();
        assert_eq!(kept.len(), KEPT);
        assert_eq!(kept[0].message, format!("e{}", KEPT + 19));

        db.add_app_errors(app, vec![error(&"é".repeat(9_000), "s1", now + 900)])
            .unwrap();
        let longest = &db.app_errors(app).unwrap()[0].message;
        assert_eq!(longest.chars().count(), MESSAGE_CHARS + 3);

        let old = "did:ad:old";
        db.add_app_errors(old, vec![error("a", "s1", now - KEPT_MILLIS - 1)])
            .unwrap();
        assert!(db.app_errors(old).unwrap().is_empty());
    }
}
