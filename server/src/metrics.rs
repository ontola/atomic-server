//! Application-level metrics exported via OpenTelemetry.
//! Each function increments a named counter by 1.
//! All functions compile to no-ops when the `telemetry` feature is disabled.

/// Increment a named OTel counter by 1.
/// The instrument is created once via OnceLock and reused on every call.
macro_rules! counter {
    ($fn_name:ident, $metric:literal, $desc:literal) => {
        pub fn $fn_name() {
            #[cfg(feature = "telemetry")]
            {
                use opentelemetry::metrics::Counter;
                use std::sync::OnceLock;
                static C: OnceLock<Counter<u64>> = OnceLock::new();
                C.get_or_init(|| {
                    opentelemetry::global::meter("atomic-server")
                        .u64_counter($metric)
                        .with_description($desc)
                        .build()
                })
                .add(1, &[]);
            }
        }
    };
}

counter!(
    commit_applied,
    "commits.applied",
    "Commits applied to the store"
);
counter!(
    resource_fetched_http,
    "resources.fetched.http",
    "Resources fetched via HTTP GET"
);
counter!(
    search_performed,
    "search.queries",
    "Full-text search queries performed"
);
counter!(drive_created, "drives.created", "Drive resources created");

/// A millisecond duration histogram with [`crate::telemetry::DURATION_BOUNDARIES_MS`]
/// as its buckets, created once and reused. Expands to nothing without the
/// `telemetry` feature.
#[cfg(feature = "telemetry")]
macro_rules! histogram {
    ($metric:literal, $desc:literal) => {{
        use opentelemetry::metrics::Histogram;
        use std::sync::OnceLock;
        static H: OnceLock<Histogram<f64>> = OnceLock::new();
        H.get_or_init(|| {
            opentelemetry::global::meter("atomic-server")
                .f64_histogram($metric)
                .with_description($desc)
                .with_unit("ms")
                .with_boundaries(crate::telemetry::DURATION_BOUNDARIES_MS.to_vec())
                .build()
        })
    }};
}

/// One WebSocket frame answered: its total time and the part of it spent
/// waiting before the work started.
#[cfg_attr(not(feature = "telemetry"), allow(unused_variables))]
pub fn ws_frame(kind: &'static str, outcome: &'static str, total_ms: f64, queue_ms: f64) {
    #[cfg(feature = "telemetry")]
    {
        use opentelemetry::KeyValue;
        let attrs = [
            KeyValue::new("ws.kind", kind),
            KeyValue::new("ws.outcome", outcome),
        ];
        histogram!(
            "atomic.ws.frame.duration",
            "WebSocket frame, from receipt to answer"
        )
        .record(total_ms, &attrs);
        histogram!(
            "atomic.ws.frame.queue",
            "WebSocket frame, time waited before its work started"
        )
        .record(queue_ms, &attrs);
    }
}

/// The request method as a bounded label: one of the standard methods, else
/// `other`, so a client cannot mint a label per request.
pub fn http_method_label(method: &str) -> &'static str {
    match method {
        "GET" => "GET",
        "HEAD" => "HEAD",
        "POST" => "POST",
        "PUT" => "PUT",
        "DELETE" => "DELETE",
        "CONNECT" => "CONNECT",
        "OPTIONS" => "OPTIONS",
        "TRACE" => "TRACE",
        "PATCH" => "PATCH",
        _ => "other",
    }
}

/// One HTTP request answered. `route` is a pattern, never a raw path.
#[cfg_attr(not(feature = "telemetry"), allow(unused_variables))]
pub fn http_request(route: String, method: &str, status_class: &'static str, ms: f64) {
    #[cfg(feature = "telemetry")]
    {
        use opentelemetry::KeyValue;
        histogram!(
            "atomic.http.request.duration",
            "HTTP request, until the response head"
        )
        .record(
            ms,
            &[
                KeyValue::new("http.route", route),
                KeyValue::new("http.request.method", http_method_label(method)),
                KeyValue::new("http.response.status_class", status_class),
            ],
        );
    }
}

/// `count` browser-side operations of `kind` that took about `ms` each (the
/// browser reports bucket counts; see `handlers::client_telemetry`).
#[cfg_attr(not(feature = "telemetry"), allow(unused_variables))]
pub fn client_op(kind: &'static str, browser: &'static str, ms: f64, count: u64) {
    #[cfg(feature = "telemetry")]
    {
        use opentelemetry::KeyValue;
        let h = histogram!(
            "atomic.client.op.duration",
            "Browser operation (fetch, list load, commit ack, local database, long task)"
        );
        let attrs = [
            KeyValue::new("client.op", kind),
            KeyValue::new("client.browser", browser),
        ];
        for _ in 0..count {
            h.record(ms, &attrs);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::http_method_label;

    #[test]
    fn methods_are_a_fixed_set() {
        assert_eq!(http_method_label("GET"), "GET");
        assert_eq!(http_method_label("PATCH"), "PATCH");
        assert_eq!(http_method_label("PROPFIND"), "other");
        assert_eq!(http_method_label("get"), "other");
    }
}
