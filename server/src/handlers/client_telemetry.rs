//! `POST /telemetry/client`: the browser's own timings, and how long the
//! Flutter app took to start.
//!
//! Much of the app's work happens in the browser (the local database, list
//! assembly, waiting for the server), so the server's spans only show half of
//! a slow screen. The browser keeps per-operation bucket counts and its few
//! slowest operations, and sends them here about once a minute
//! (`browser/lib/src/client-telemetry.ts`). They become the
//! `atomic.client.op.duration` histogram, and every operation over
//! [`SLOW_MS`] a `client.slow_op` span with its breakdown.
//!
//! The Flutter app sends one report per cold start
//! ([`APP_OP_KINDS`], `flutter/lib/atomic/startup_timings.dart`), in the same
//! shape: its `browser` is the kind of app (`android-app`).
//!
//! Only while OpenTelemetry export is on; otherwise this answers 404 and the
//! client was never told to send anything (it only reports to a server whose
//! `AUTH_OK` lists `client-telemetry`). A report carries operation kinds from
//! a fixed list, durations, counts, the app version and a browser family:
//! never a subject, URL, content or agent. Anything else in the body is
//! ignored, values are clamped, and the body and request rate are capped.

use std::sync::OnceLock;

use actix_web::{web, HttpRequest, HttpResponse};
use serde::Deserialize;

use crate::rate_limit::WriteRateLimiter;
use crate::telemetry::DURATION_BOUNDARIES_MS;

pub const PATH: &str = "/telemetry/client";

/// A full report is about 2 KB.
pub const MAX_BODY_BYTES: usize = 16 * 1024;
/// Reports per minute from one peer address. Generous, because a node behind
/// a reverse proxy sees every browser as the proxy's address.
const REPORTS_PER_MINUTE: u32 = 240;
const MAX_OPS: usize = 32;
const MAX_SLOW: usize = 10;
const MAX_BUCKET_COUNT: u64 = 1_000;
/// Histogram recordings one report may cause, all buckets together. A
/// browser reports about once a minute, so this is far above a real tab's
/// count and keeps one request's work small.
const MAX_RECORDS: u64 = 2_000;
/// Ten minutes: anything longer is a suspended tab, not a slow operation.
const MAX_MS: f64 = 600_000.0;
/// A reported operation at least this slow becomes a span of its own.
pub const SLOW_MS: f64 = 1000.0;

/// The operations a browser may report. Must match `ClientOpKind` in
/// `browser/lib/src/client-telemetry.ts`.
pub const OP_KINDS: &[&str] = &[
    "resource.fetch",
    "resource.fetch_many",
    "query.fetch",
    "collection.load",
    "collection.server",
    "collection.local",
    "commit.ack",
    "clientdb.queue",
    "clientdb.call",
    "clientdb.open",
    "ws.auth",
    "longtask",
];

/// The parts of a cold start the Flutter app may report. Must match
/// `StartupTimings.kinds` in `flutter/lib/atomic/startup_timings.dart`.
pub const APP_OP_KINDS: &[&str] = &["app.first_frame", "app.db_open", "app.ready"];

/// What a report may call its client: a browser family, or a Flutter app by
/// the platform it runs on.
const BROWSERS: &[&str] = &["chrome", "edge", "firefox", "safari", "other"];
const APPS: &[&str] = &["android-app", "ios-app", "desktop-app"];

#[derive(Deserialize)]
struct RawReport {
    v: u32,
    #[serde(default)]
    app: Option<String>,
    #[serde(default)]
    browser: Option<String>,
    #[serde(default)]
    ops: Vec<RawOp>,
    #[serde(default)]
    slow: Vec<RawSlow>,
}

#[derive(Deserialize)]
struct RawOp {
    k: String,
    b: Vec<u64>,
}

#[derive(Deserialize)]
struct RawSlow {
    k: String,
    ms: f64,
    #[serde(default)]
    server: Option<f64>,
    #[serde(default)]
    local: Option<f64>,
    #[serde(default)]
    queue: Option<f64>,
    #[serde(default)]
    wait: Option<f64>,
    #[serde(default)]
    hidden: Option<f64>,
    #[serde(default)]
    stall: Option<f64>,
    #[serde(default)]
    behind: Option<f64>,
}

/// A report after validation: only known kinds, clamped values.
#[derive(Debug, PartialEq)]
pub struct Report {
    pub app: String,
    pub browser: &'static str,
    /// Per kind, a count per bucket of [`DURATION_BOUNDARIES_MS`] (one more
    /// than there are boundaries: the last is everything above).
    pub ops: Vec<(&'static str, Vec<u64>)>,
    pub slow: Vec<SlowOp>,
}

#[derive(Debug, PartialEq)]
pub struct SlowOp {
    pub kind: &'static str,
    pub ms: f64,
    pub server_ms: Option<f64>,
    pub local_ms: Option<f64>,
    pub queue_ms: Option<f64>,
    /// Before the request could go out: the socket connecting, `AUTH`.
    pub wait_ms: Option<f64>,
    /// The page was hidden (a background tab's timers run late).
    pub hidden_ms: Option<f64>,
    /// The page's main thread was blocked by other work.
    pub stall_ms: Option<f64>,
    /// Kilobytes that arrived on the same socket ahead of the answer.
    pub behind_kb: Option<f64>,
}

fn known_kind(kind: &str) -> Option<&'static str> {
    OP_KINDS
        .iter()
        .chain(APP_OP_KINDS)
        .copied()
        .find(|k| *k == kind)
}

fn clamp_ms(ms: f64) -> Option<f64> {
    ms.is_finite().then(|| ms.clamp(0.0, MAX_MS))
}

/// A gigabyte: more ahead of one answer is not a measurement.
const MAX_KB: f64 = 1_048_576.0;

fn clamp_kb(kb: f64) -> Option<f64> {
    kb.is_finite().then(|| kb.clamp(0.0, MAX_KB))
}

/// A version string as the app reports it (`0.42.0`, `0.42.0-dev+abc`), or
/// `unknown`. Bounded, so it can be an attribute.
fn clean_version(app: Option<&str>) -> String {
    match app {
        Some(v)
            if !v.is_empty()
                && v.len() <= 40
                && v.chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_')) =>
        {
            v.to_string()
        }
        _ => "unknown".to_string(),
    }
}

/// Parses and validates a report. Unknown kinds and malformed entries are
/// dropped rather than failing the report, so an older server keeps what it
/// understands of a newer app's report.
pub fn parse_report(body: &[u8]) -> Result<Report, &'static str> {
    let raw: RawReport = serde_json::from_slice(body).map_err(|_| "not a report")?;
    if raw.v != 1 {
        return Err("unknown report version");
    }
    if raw.ops.len() > MAX_OPS || raw.slow.len() > MAX_SLOW {
        return Err("too many entries");
    }
    let browser = raw
        .browser
        .as_deref()
        .and_then(|b| {
            BROWSERS
                .iter()
                .chain(APPS)
                .copied()
                .find(|known| *known == b)
        })
        .unwrap_or("other");
    let mut budget = MAX_RECORDS;
    let mut ops = Vec::new();
    for op in raw.ops {
        let Some(kind) = known_kind(&op.k) else {
            continue;
        };
        if op.b.len() != DURATION_BOUNDARIES_MS.len() + 1 {
            continue;
        }
        let counts: Vec<u64> =
            op.b.into_iter()
                .map(|count| {
                    let count = count.min(MAX_BUCKET_COUNT).min(budget);
                    budget -= count;
                    count
                })
                .collect();
        ops.push((kind, counts));
    }
    let slow = raw
        .slow
        .into_iter()
        .filter_map(|s| {
            Some(SlowOp {
                kind: known_kind(&s.k)?,
                ms: clamp_ms(s.ms)?,
                server_ms: s.server.and_then(clamp_ms),
                local_ms: s.local.and_then(clamp_ms),
                queue_ms: s.queue.and_then(clamp_ms),
                wait_ms: s.wait.and_then(clamp_ms),
                hidden_ms: s.hidden.and_then(clamp_ms),
                stall_ms: s.stall.and_then(clamp_ms),
                behind_kb: s.behind.and_then(clamp_kb),
            })
        })
        .collect();
    Ok(Report {
        app: clean_version(raw.app.as_deref()),
        browser,
        ops,
        slow,
    })
}

/// The value recorded for one count in bucket `index`: its midpoint, so it
/// lands in the same bucket of the server's histogram.
pub fn bucket_value(index: usize) -> f64 {
    let b = DURATION_BOUNDARIES_MS;
    match index {
        0 => b[0] / 2.0,
        i if i < b.len() => (b[i - 1] + b[i]) / 2.0,
        _ => b[b.len() - 1] * 1.5,
    }
}

fn record(report: &Report) {
    for (kind, counts) in &report.ops {
        for (index, count) in counts.iter().enumerate() {
            if *count > 0 {
                crate::metrics::client_op(kind, report.browser, bucket_value(index), *count);
            }
        }
    }
    for slow in report.slow.iter().filter(|s| s.ms >= SLOW_MS) {
        // Reported after the fact, so the span marks the report, and the
        // duration is an attribute. A root span, findable by itself.
        let span = tracing::info_span!(
            parent: None,
            "client.slow_op",
            otel.name = "client slow_op",
            client.op = slow.kind,
            client.duration_ms = slow.ms,
            client.server_ms = tracing::field::Empty,
            client.local_ms = tracing::field::Empty,
            client.queue_ms = tracing::field::Empty,
            client.wait_ms = tracing::field::Empty,
            client.hidden_ms = tracing::field::Empty,
            client.stall_ms = tracing::field::Empty,
            client.behind_kb = tracing::field::Empty,
            client.browser = report.browser,
            client.app_version = report.app.as_str(),
        );
        if let Some(ms) = slow.server_ms {
            span.record("client.server_ms", ms);
        }
        if let Some(ms) = slow.local_ms {
            span.record("client.local_ms", ms);
        }
        if let Some(ms) = slow.queue_ms {
            span.record("client.queue_ms", ms);
        }
        if let Some(ms) = slow.wait_ms {
            span.record("client.wait_ms", ms);
        }
        if let Some(ms) = slow.hidden_ms {
            span.record("client.hidden_ms", ms);
        }
        if let Some(ms) = slow.stall_ms {
            span.record("client.stall_ms", ms);
        }
        if let Some(kb) = slow.behind_kb {
            span.record("client.behind_kb", kb);
        }
    }
}

fn limiter() -> &'static WriteRateLimiter {
    static LIMITER: OnceLock<WriteRateLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| WriteRateLimiter::new(0, REPORTS_PER_MINUTE))
}

pub async fn handle(req: HttpRequest, body: web::Bytes) -> HttpResponse {
    handle_report(&req, &body, crate::telemetry::export_enabled())
}

fn handle_report(req: &HttpRequest, body: &[u8], export_on: bool) -> HttpResponse {
    if !export_on {
        return HttpResponse::NotFound().finish();
    }
    if body.len() > MAX_BODY_BYTES {
        return HttpResponse::PayloadTooLarge().finish();
    }
    if limiter()
        .check(&crate::helpers::peer_ip(req), true)
        .is_err()
    {
        return HttpResponse::TooManyRequests().finish();
    }
    match parse_report(body) {
        Ok(report) => {
            record(&report);
            HttpResponse::NoContent().finish()
        }
        Err(reason) => HttpResponse::BadRequest().body(reason),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buckets(value: u64) -> Vec<u64> {
        vec![value; DURATION_BOUNDARIES_MS.len() + 1]
    }

    fn body(json: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&json).unwrap()
    }

    #[test]
    fn a_report_keeps_only_known_kinds() {
        let report = parse_report(&body(serde_json::json!({
            "v": 1,
            "app": "0.42.0",
            "browser": "firefox",
            "ops": [
                { "k": "collection.load", "b": buckets(1) },
                { "k": "https://example.com/secret", "b": buckets(1) },
                { "k": "commit.ack", "b": [1, 2] },
            ],
            "slow": [
                { "k": "collection.load", "ms": 3200.5, "server": 2900, "queue": 250, "hidden": 40, "stall": 120, "subject": "did:ad:x" },
                { "k": "resource.fetch", "ms": 6100, "wait": 15, "server": 6000, "local": 85, "behind": 20480 },
                { "k": "made.up", "ms": 5000 },
            ],
            "extra": "ignored",
        })))
        .unwrap();
        assert_eq!(report.app, "0.42.0");
        assert_eq!(report.browser, "firefox");
        assert_eq!(report.ops, vec![("collection.load", buckets(1))]);
        assert_eq!(
            report.slow,
            vec![
                SlowOp {
                    kind: "collection.load",
                    ms: 3200.5,
                    server_ms: Some(2900.0),
                    local_ms: None,
                    queue_ms: Some(250.0),
                    wait_ms: None,
                    hidden_ms: Some(40.0),
                    stall_ms: Some(120.0),
                    behind_kb: None,
                },
                SlowOp {
                    kind: "resource.fetch",
                    ms: 6100.0,
                    server_ms: Some(6000.0),
                    local_ms: Some(85.0),
                    queue_ms: None,
                    wait_ms: Some(15.0),
                    hidden_ms: None,
                    stall_ms: None,
                    behind_kb: Some(20480.0),
                }
            ]
        );
    }

    #[test]
    fn values_are_clamped() {
        let report = parse_report(&body(serde_json::json!({
            "v": 1,
            "app": "<script>",
            "browser": "netscape",
            "ops": [
                { "k": "longtask", "b": buckets(1_000_000) },
                { "k": "clientdb.queue", "b": buckets(1_000_000) },
                { "k": "clientdb.call", "b": buckets(1_000_000) },
                { "k": "query.fetch", "b": buckets(1_000_000) },
            ],
            "slow": [{ "k": "longtask", "ms": 1e12, "local": -5 }],
        })))
        .unwrap();
        assert_eq!(report.app, "unknown");
        assert_eq!(report.browser, "other");
        let total: u64 = report.ops.iter().flat_map(|(_, b)| b).sum();
        assert_eq!(total, MAX_RECORDS, "one report records at most this many");
        assert_eq!(report.ops[0].1[0], MAX_BUCKET_COUNT, "a bucket is capped");
        assert_eq!(report.ops[3].1.iter().sum::<u64>(), 0, "the budget ran out");
        assert_eq!(report.slow[0].ms, MAX_MS);
        assert_eq!(report.slow[0].local_ms, Some(0.0));
    }

    #[test]
    fn malformed_reports_are_refused() {
        assert!(parse_report(b"not json").is_err());
        assert!(parse_report(&body(serde_json::json!({ "v": 2 }))).is_err());
        let many: Vec<_> = (0..MAX_OPS + 1)
            .map(|_| serde_json::json!({ "k": "longtask", "b": buckets(0) }))
            .collect();
        assert!(parse_report(&body(serde_json::json!({ "v": 1, "ops": many }))).is_err());
        // A minimal report is fine.
        assert!(parse_report(&body(serde_json::json!({ "v": 1 }))).is_ok());
    }

    #[test]
    fn a_bucket_value_lands_in_its_own_bucket() {
        let b = DURATION_BOUNDARIES_MS;
        for index in 0..=b.len() {
            let value = bucket_value(index);
            let lower = if index == 0 { 0.0 } else { b[index - 1] };
            assert!(value > lower, "bucket {index}");
            if index < b.len() {
                assert!(value <= b[index], "bucket {index}");
            }
        }
    }

    #[test]
    fn kinds_match_the_browser() {
        // The browser's list, as written in its source.
        let source = include_str!("../../../browser/lib/src/client-telemetry.ts");
        for kind in OP_KINDS {
            assert!(
                source.contains(&format!("'{kind}'")),
                "{kind} is missing from client-telemetry.ts"
            );
        }
        let boundaries = DURATION_BOUNDARIES_MS
            .iter()
            .map(|b| format!("{b}"))
            .collect::<Vec<_>>()
            .join(",");
        let compact: String = source
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .replace(",]", "]");
        assert!(
            compact.contains(&format!("CLIENT_BUCKETS_MS=[{boundaries}]")),
            "CLIENT_BUCKETS_MS must be [{boundaries}]"
        );
    }

    #[test]
    fn an_app_reports_its_start() {
        let mut ready = buckets(0);
        ready[9] = 1;
        for app in APPS {
            let report = parse_report(&body(serde_json::json!({
                "v": 1,
                "app": "0.42.2",
                "browser": app,
                "ops": [{ "k": "app.ready", "b": ready }],
                "slow": [{ "k": "app.ready", "ms": 1830 }],
            })))
            .unwrap();
            assert_eq!(report.browser, *app);
            assert_eq!(report.ops, vec![("app.ready", ready.clone())]);
            assert_eq!(report.slow[0].kind, "app.ready");
            assert_eq!(report.slow[0].ms, 1830.0);
        }
    }

    #[test]
    fn app_kinds_match_the_flutter_app() {
        // The app's lists, as written in its source. They are not the
        // browser's, so they are not in `ClientOpKind`.
        let source: String = include_str!("../../../flutter/lib/atomic/startup_timings.dart")
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        let quoted = |names: &[&str]| names.iter().map(|n| format!("'{n}',")).collect::<String>();
        for (name, list) in [
            ("kinds", quoted(APP_OP_KINDS)),
            ("families", quoted(APPS)),
            (
                "bucketsMs",
                DURATION_BOUNDARIES_MS
                    .iter()
                    .map(|b| format!("{b},"))
                    .collect(),
            ),
        ] {
            assert!(
                source.contains(&format!("{name}=[{list}]")),
                "{name} in startup_timings.dart must be [{list}]"
            );
        }
        for kind in APP_OP_KINDS {
            assert!(!OP_KINDS.contains(kind));
        }
    }

    #[actix_rt::test]
    async fn without_export_nothing_is_taken() {
        let req = actix_web::test::TestRequest::post()
            .uri(PATH)
            .to_http_request();
        let ok = body(serde_json::json!({ "v": 1 }));
        assert_eq!(handle_report(&req, &ok, false).status(), 404);
        assert_eq!(handle_report(&req, &ok, true).status(), 204);
        assert_eq!(handle_report(&req, b"{", true).status(), 400);
        let big = vec![b' '; MAX_BODY_BYTES + 1];
        assert_eq!(handle_report(&req, &big, true).status(), 413);
    }
}
