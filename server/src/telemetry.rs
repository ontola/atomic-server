//! Latency telemetry: one root span per handled WebSocket frame, the duration
//! histograms behind them, and the HTTP request histogram.
//!
//! The question this answers is *when* production is slow, and where the time
//! goes. The app fetches nearly everything over the WebSocket (a collection
//! list is a `GET` of a `/query?…` URL), and the connection's own span lives
//! for hours, so before this a slow list was invisible. Every frame now gets a
//! short root span of its own, findable by itself, with the time it waited
//! before work started (`queue_ms`: the blocking pool, the connection's sync
//! turn) apart from the time the work took.
//!
//! All of it is off unless OpenTelemetry export is (`--trace opentelemetry`,
//! see `trace.rs`): [`export_enabled`] gates every span and every recording,
//! so a stock server pays one relaxed atomic load per frame.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use actix_web::{
    body::MessageBody,
    dev::{ServiceRequest, ServiceResponse},
    middleware::Next,
    Error,
};

use crate::handlers::ws_v2;

static EXPORT_ON: AtomicBool = AtomicBool::new(false);

/// Called once by `init_tracing` when the OTLP exporters are installed.
#[cfg_attr(not(feature = "telemetry"), allow(dead_code))]
pub fn set_export_enabled(on: bool) {
    EXPORT_ON.store(on, Ordering::Relaxed);
}

/// Whether spans and metrics are exported anywhere. Without the `telemetry`
/// feature this is always false.
pub fn export_enabled() -> bool {
    cfg!(feature = "telemetry") && EXPORT_ON.load(Ordering::Relaxed)
}

/// Histogram bucket boundaries in milliseconds, shared by every duration this
/// server records, the browser's included (`CLIENT_BUCKETS_MS` in
/// `browser/lib/src/client-telemetry.ts` must match).
pub const DURATION_BOUNDARIES_MS: &[f64] = &[
    1.0, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 500.0, 1000.0, 2500.0, 5000.0, 10000.0, 30000.0,
];

/// What a frame was, as a low-cardinality label. Frames that do no work worth
/// timing (`KEEPALIVE`, `EPHEMERAL`, `HELLO`, unsubscribes from the text
/// protocol) have none and get no span.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    Auth,
    Get,
    /// A `GET` of a list: a `/query`, `/search` or collection URL.
    Query,
    GetMany,
    Commit,
    Sync,
    SyncPush,
    Sub,
    Unsub,
    Blob,
    /// Text `SUBSCRIBE_INDEX_STATUS`, which reads the drive.
    IndexStatus,
    /// Text `RBSR_ITEMS`, the drive inventory.
    DriveItems,
}

impl FrameKind {
    pub fn as_str(self) -> &'static str {
        match self {
            FrameKind::Auth => "auth",
            FrameKind::Get => "get",
            FrameKind::Query => "query",
            FrameKind::GetMany => "get_many",
            FrameKind::Commit => "commit",
            FrameKind::Sync => "sync",
            FrameKind::SyncPush => "sync_push",
            FrameKind::Sub => "sub",
            FrameKind::Unsub => "unsub",
            FrameKind::Blob => "blob",
            FrameKind::IndexStatus => "index_status",
            FrameKind::DriveItems => "drive_items",
        }
    }

    fn span_name(self) -> &'static str {
        match self {
            FrameKind::Auth => "ws auth",
            FrameKind::Get => "ws get",
            FrameKind::Query => "ws query",
            FrameKind::GetMany => "ws get_many",
            FrameKind::Commit => "ws commit",
            FrameKind::Sync => "ws sync",
            FrameKind::SyncPush => "ws sync_push",
            FrameKind::Sub => "ws sub",
            FrameKind::Unsub => "ws unsub",
            FrameKind::Blob => "ws blob",
            FrameKind::IndexStatus => "ws index_status",
            FrameKind::DriveItems => "ws drive_items",
        }
    }
}

/// The kind of a binary frame, or `None` for one not worth a span.
pub fn classify_binary(bin: &[u8]) -> Option<FrameKind> {
    let (&tag, payload) = bin.split_first()?;
    Some(match tag {
        ws_v2::tag::AUTH => FrameKind::Auth,
        ws_v2::tag::GET => match ws_v2::decode_get(payload) {
            Some(get) if is_list_subject(get.subject) => FrameKind::Query,
            _ => FrameKind::Get,
        },
        ws_v2::tag::GET_MANY => FrameKind::GetMany,
        ws_v2::tag::COMMIT => FrameKind::Commit,
        ws_v2::tag::SYNC => FrameKind::Sync,
        ws_v2::tag::SYNC_PUSH => FrameKind::SyncPush,
        ws_v2::tag::SUB => FrameKind::Sub,
        ws_v2::tag::UNSUB => FrameKind::Unsub,
        ws_v2::tag::BLOB_REQUEST | ws_v2::tag::BLOB_RESPONSE => FrameKind::Blob,
        _ => return None,
    })
}

/// The kind of a text frame, or `None` for one that only registers or drops
/// a subscription with the commit monitor.
pub fn classify_text(text: &str) -> Option<FrameKind> {
    if text.starts_with("SUBSCRIBE_INDEX_STATUS ") {
        Some(FrameKind::IndexStatus)
    } else if text.starts_with("RBSR_ITEMS ") {
        Some(FrameKind::DriveItems)
    } else {
        None
    }
}

/// Whether a `GET` subject is a list: an endpoint that pages members
/// (`/query`, `/search`, `/collections…`, `/commits`), or any URL with paging
/// parameters. Only the path is looked at; the subject itself is never
/// recorded.
pub fn is_list_subject(subject: &str) -> bool {
    let after_scheme = subject
        .split_once("://")
        .map(|(_, rest)| rest.find('/').map_or("", |i| &rest[i..]))
        .or_else(|| subject.strip_prefix("internal:"))
        .unwrap_or(subject);
    let (path, query) = after_scheme.split_once('?').unwrap_or((after_scheme, ""));
    let path = path.trim_end_matches('/');
    let list_path = path == "/query"
        || path == "/search"
        || path == "/commits"
        || path == "/collections"
        || path.starts_with("/collections/");
    list_path
        || query
            .split('&')
            .any(|pair| pair.starts_with("current_page=") || pair.starts_with("page_size="))
}

/// How a frame ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Ok,
    Error,
    /// Refused for load: a rate limit or the in-flight write cap (`BUSY`).
    Busy,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Outcome::Ok => "ok",
            Outcome::Error => "error",
            Outcome::Busy => "busy",
        }
    }

    /// The outcome told by the frames sent in answer: an `ERROR` among them
    /// makes it an error (`busy` for code `BUSY`). The items inside a
    /// `GET_MANY_RESULT` are not looked at; the request as a whole succeeded.
    pub fn of_frames<B: AsRef<[u8]>>(frames: &[B]) -> Outcome {
        for frame in frames {
            let frame = frame.as_ref();
            if frame.first() == Some(&ws_v2::tag::ERROR) {
                let code = frame
                    .get(3..5)
                    .map(|b| u16::from_be_bytes([b[0], b[1]]))
                    .unwrap_or(ws_v2::error_code::UNKNOWN);
                return if code == ws_v2::error_code::BUSY {
                    Outcome::Busy
                } else {
                    Outcome::Error
                };
            }
        }
        Outcome::Ok
    }
}

const NOT_STARTED: u64 = u64::MAX;

struct FrameTimerInner {
    kind: FrameKind,
    received: Instant,
    /// Nanoseconds after `received` that the work started.
    started_ns: AtomicU64,
    finished: AtomicBool,
    span: tracing::Span,
}

/// Times one frame from receipt to answer. A cheap clone (an `Arc`), so the
/// work future can [`mark_started`](Self::mark_started) while the actor keeps
/// a copy to [`finish`](Self::finish). Inert when export is off.
#[derive(Clone, Default)]
pub struct FrameTimer(Option<Arc<FrameTimerInner>>);

impl FrameTimer {
    /// `classify` is only called while export is on, so a stock server pays
    /// one atomic load per frame and never looks inside it.
    pub fn new(classify: impl FnOnce() -> Option<FrameKind>) -> Self {
        if !export_enabled() {
            return FrameTimer(None);
        }
        let Some(kind) = classify() else {
            return FrameTimer(None);
        };
        // A root span: the connection's span lives as long as the socket and
        // is only exported when it closes, so nesting under it would hide
        // every frame for hours.
        let span = tracing::info_span!(
            parent: None,
            "ws.frame",
            otel.name = kind.span_name(),
            otel.kind = "server",
            ws.kind = kind.as_str(),
            ws.outcome = tracing::field::Empty,
            ws.queue_ms = tracing::field::Empty,
            ws.work_ms = tracing::field::Empty,
            ws.response_frames = tracing::field::Empty,
            ws.response_bytes = tracing::field::Empty,
            ws.sent_ms = tracing::field::Empty,
            otel.status_code = tracing::field::Empty,
        );
        FrameTimer(Some(Arc::new(FrameTimerInner {
            kind,
            received: Instant::now(),
            started_ns: AtomicU64::new(NOT_STARTED),
            finished: AtomicBool::new(false),
            span,
        })))
    }

    /// The span to run the frame's work in, so its own spans nest under it.
    pub fn span(&self) -> tracing::Span {
        self.0
            .as_ref()
            .map_or_else(tracing::Span::none, |inner| inner.span.clone())
    }

    /// The work is starting now. Only the first call counts.
    pub fn mark_started(&self) {
        if let Some(inner) = &self.0 {
            let ns = inner
                .received
                .elapsed()
                .as_nanos()
                .min(u64::MAX as u128 - 1) as u64;
            let _ = inner.started_ns.compare_exchange(
                NOT_STARTED,
                ns,
                Ordering::Relaxed,
                Ordering::Relaxed,
            );
        }
    }

    /// The frame was answered: record the span's attributes and the
    /// histograms. Only the first call counts.
    pub fn finish<B: AsRef<[u8]>>(&self, outcome: Outcome, frames: &[B]) {
        let Some(inner) = &self.0 else { return };
        if inner.finished.swap(true, Ordering::Relaxed) {
            return;
        }
        let total_ms = inner.received.elapsed().as_secs_f64() * 1000.0;
        let started = inner.started_ns.load(Ordering::Relaxed);
        // Never started (refused before any work): all of it was queue-free
        // work on the actor.
        let queue_ms = if started == NOT_STARTED {
            0.0
        } else {
            (started as f64 / 1_000_000.0).min(total_ms)
        };
        let work_ms = total_ms - queue_ms;
        let bytes: usize = frames.iter().map(|f| f.as_ref().len()).sum();
        let span = &inner.span;
        span.record("ws.outcome", outcome.as_str());
        span.record("ws.queue_ms", queue_ms);
        span.record("ws.work_ms", work_ms);
        // i64: the OpenTelemetry layer exports a u64 as a string.
        span.record("ws.response_frames", frames.len() as i64);
        span.record("ws.response_bytes", bytes as i64);
        if outcome != Outcome::Ok {
            span.record("otel.status_code", "ERROR");
        }
        crate::metrics::ws_frame(inner.kind.as_str(), outcome.as_str(), total_ms, queue_ms);
    }
}

impl FrameTimer {
    /// The last answer frame was handed to the socket writer: `ws.sent_ms`,
    /// from receipt. Only for answers written in turns (a drive pull), where
    /// this is later than [`finish`](Self::finish), whose `work_ms` stays the
    /// time to compute the answer.
    pub fn sent(&self) {
        if let Some(inner) = &self.0 {
            inner.span.record(
                "ws.sent_ms",
                inner.received.elapsed().as_secs_f64() * 1000.0,
            );
        }
    }
}

/// The capability that tells a browser this server takes its timings at
/// `POST /telemetry/client`. Listed on `AUTH_OK` only while export is on, so
/// a server without telemetry never receives a report.
pub const CAP_CLIENT_TELEMETRY: &str = "client-telemetry";

/// Adds [`CAP_CLIENT_TELEMETRY`] to an `AUTH_OK` frame when `on`; any other
/// frame, or any frame while off, is returned as it was.
pub fn advertise_client_telemetry(frame: Vec<u8>, on: bool) -> Vec<u8> {
    if !on || frame.first() != Some(&ws_v2::tag::AUTH_OK) {
        return frame;
    }
    let mut caps = ws_v2::decode_auth_ok(&frame[1..]);
    if caps.iter().any(|c| c == CAP_CLIENT_TELEMETRY) {
        return frame;
    }
    caps.push(CAP_CLIENT_TELEMETRY.to_string());
    let caps: Vec<&str> = caps.iter().map(String::as_str).collect();
    ws_v2::encode_auth_ok_with_caps(&caps)
}

/// A bounded label for an HTTP route: the route pattern (`/blob/{hash}`),
/// never the raw path. The catch-all resource route is named by its first
/// path segment when that is a list endpoint, else `/{resource}`.
pub fn http_route_label(pattern: Option<&str>, path: &str) -> String {
    let Some(pattern) = pattern else {
        return "unmatched".to_string();
    };
    // A catch-all segment (`{tail:.*}`, `{path:.*}`) would make every path
    // its own route.
    if !pattern.contains(":.*}") {
        return pattern.to_string();
    }
    let first = path.trim_start_matches('/').split('/').next().unwrap_or("");
    match first {
        "" => "/".to_string(),
        "query" | "search" | "commits" | "collections" | "path" | "versions" | "all-versions"
        | "export" | "import" | "setup" => format!("/{first}"),
        _ => "/{resource}".to_string(),
    }
}

/// `2xx`, `4xx`, … for a status code.
pub fn status_class(status: u16) -> &'static str {
    match status {
        100..=199 => "1xx",
        200..=299 => "2xx",
        300..=399 => "3xx",
        400..=499 => "4xx",
        _ => "5xx",
    }
}

/// Middleware: records `atomic.http.request.duration` by route pattern,
/// method and status class. Measures until the response head is ready (a
/// streamed body is not waited for). Nothing is done while export is off.
pub async fn http_metrics(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    if !export_enabled() {
        return next.call(req).await;
    }
    let start = Instant::now();
    let method = req.method().clone();
    let res = next.call(req).await;
    let ms = start.elapsed().as_secs_f64() * 1000.0;
    let (route, status) = match &res {
        Ok(res) => (
            http_route_label(
                res.request().match_pattern().as_deref(),
                res.request().path(),
            ),
            res.status().as_u16(),
        ),
        Err(e) => (
            "unmatched".to_string(),
            e.as_response_error().status_code().as_u16(),
        ),
    };
    crate::metrics::http_request(route, method.as_str(), status_class(status), ms);
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(subject: &str) -> Vec<u8> {
        let mut frame = vec![ws_v2::tag::GET, 0, 1];
        frame.extend_from_slice(subject.as_bytes());
        frame
    }

    #[test]
    fn a_get_of_a_list_is_a_query() {
        for list in [
            "https://atomicdata.dev/query?property=x&value=y&current_page=0",
            "http://localhost:9883/search?q=hello",
            "internal:/query?property=x",
            "https://example.com/commits",
            "https://example.com/collections/classes?page_size=30",
            "https://example.com/some/thing?current_page=2",
        ] {
            assert_eq!(
                classify_binary(&get(list)),
                Some(FrameKind::Query),
                "{list}"
            );
        }
        for single in [
            "atomic:abc123",
            "did:ad:abc123",
            "https://atomicdata.dev/properties/name",
            "https://example.com/querystring-lookalike",
            "https://example.com/my-page?query=1",
        ] {
            assert_eq!(
                classify_binary(&get(single)),
                Some(FrameKind::Get),
                "{single}"
            );
        }
    }

    #[test]
    fn frames_are_classified_by_tag() {
        use ws_v2::tag;
        let cases = [
            (tag::AUTH, Some(FrameKind::Auth)),
            (tag::GET_MANY, Some(FrameKind::GetMany)),
            (tag::COMMIT, Some(FrameKind::Commit)),
            (tag::SYNC, Some(FrameKind::Sync)),
            (tag::SYNC_PUSH, Some(FrameKind::SyncPush)),
            (tag::SUB, Some(FrameKind::Sub)),
            (tag::UNSUB, Some(FrameKind::Unsub)),
            (tag::BLOB_REQUEST, Some(FrameKind::Blob)),
            (tag::BLOB_RESPONSE, Some(FrameKind::Blob)),
            // Pings and cursors are never timed.
            (tag::KEEPALIVE, None),
            (tag::EPHEMERAL, None),
            (tag::HELLO, None),
        ];
        for (t, kind) in cases {
            assert_eq!(classify_binary(&[t, 0, 0]), kind, "tag 0x{t:02x}");
        }
        assert_eq!(classify_binary(&[]), None);
    }

    #[test]
    fn text_frames_that_do_work_are_classified() {
        assert_eq!(
            classify_text("SUBSCRIBE_INDEX_STATUS {}"),
            Some(FrameKind::IndexStatus)
        );
        assert_eq!(classify_text("RBSR_ITEMS {}"), Some(FrameKind::DriveItems));
        assert_eq!(classify_text("LORO_SYNC_SUBSCRIBE {}"), None);
        assert_eq!(classify_text("PRESENCE_UNSUBSCRIBE {}"), None);
    }

    #[test]
    fn outcome_reads_the_answer() {
        let ok: Vec<Vec<u8>> = vec![vec![ws_v2::tag::UPDATE, 0, 1]];
        assert_eq!(Outcome::of_frames(&ok), Outcome::Ok);
        let busy = vec![ws_v2::encode_error(1, ws_v2::error_code::BUSY, "slow down")];
        assert_eq!(Outcome::of_frames(&busy), Outcome::Busy);
        let refused = vec![ws_v2::encode_error(
            1,
            ws_v2::error_code::UNAUTHORIZED_READ,
            "no",
        )];
        assert_eq!(Outcome::of_frames(&refused), Outcome::Error);
        assert_eq!(Outcome::of_frames::<Vec<u8>>(&[]), Outcome::Ok);
    }

    #[test]
    fn a_timer_is_inert_while_export_is_off() {
        // Export is never switched on in unit tests.
        let timer = FrameTimer::new(|| panic!("never classified while export is off"));
        assert!(timer.0.is_none());
        assert!(timer.span().is_none());
        timer.mark_started();
        timer.finish::<Vec<u8>>(Outcome::Ok, &[]);
    }

    #[test]
    fn a_timer_splits_queue_from_work() {
        let inner = FrameTimerInner {
            kind: FrameKind::Sync,
            received: Instant::now() - std::time::Duration::from_millis(50),
            started_ns: AtomicU64::new(NOT_STARTED),
            finished: AtomicBool::new(false),
            span: tracing::Span::none(),
        };
        let timer = FrameTimer(Some(Arc::new(inner)));
        timer.mark_started();
        let first = timer.0.as_ref().unwrap().started_ns.load(Ordering::Relaxed);
        assert!(first >= 50_000_000, "queue time counts from receipt");
        std::thread::sleep(std::time::Duration::from_millis(2));
        timer.mark_started();
        assert_eq!(
            timer.0.as_ref().unwrap().started_ns.load(Ordering::Relaxed),
            first,
            "only the first start counts"
        );
        timer.finish::<Vec<u8>>(Outcome::Ok, &[]);
        assert!(timer.0.as_ref().unwrap().finished.load(Ordering::Relaxed));
    }

    #[test]
    fn auth_ok_lists_client_telemetry_only_while_exporting() {
        let auth_ok = ws_v2::encode_auth_ok();
        assert_eq!(advertise_client_telemetry(auth_ok.clone(), false), auth_ok);
        let advertised = advertise_client_telemetry(auth_ok, true);
        let caps = ws_v2::decode_auth_ok(&advertised[1..]);
        assert!(caps.iter().any(|c| c == CAP_CLIENT_TELEMETRY));
        assert!(caps.iter().any(|c| c == "get-many"), "keeps the others");
        // Once is enough, and other frames pass through.
        assert_eq!(
            advertise_client_telemetry(advertised.clone(), true),
            advertised
        );
        let error = ws_v2::encode_error(0, 8, "nope");
        assert_eq!(advertise_client_telemetry(error.clone(), true), error);
    }

    #[test]
    fn http_routes_are_patterns_not_paths() {
        assert_eq!(
            http_route_label(Some("/blob/{hash}"), "/blob/abc"),
            "/blob/{hash}"
        );
        assert_eq!(http_route_label(None, "/assets/x.js"), "unmatched");
        assert_eq!(http_route_label(Some("{tail:.*}"), "/query"), "/query");
        assert_eq!(
            http_route_label(Some("/{tail:.*}"), "/commits/xyz"),
            "/commits"
        );
        assert_eq!(
            http_route_label(Some("{tail:.*}"), "/agents/secret-looking-id"),
            "/{resource}"
        );
        assert_eq!(http_route_label(Some("{tail:.*}"), "/"), "/");
        assert_eq!(
            http_route_label(Some("/{path:.*}"), "/some/page"),
            "/{resource}"
        );
    }

    #[test]
    fn status_classes() {
        assert_eq!(status_class(204), "2xx");
        assert_eq!(status_class(404), "4xx");
        assert_eq!(status_class(503), "5xx");
    }
}
