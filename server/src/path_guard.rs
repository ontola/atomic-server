//! Refuses request paths that contain `.` or `..` segments.
//!
//! Actix matches routes on the raw path, while handlers and some clients
//! resolve dot segments (`/a/../bind-drive` names `/bind-drive`). When the two
//! disagree, a request can be routed to a different handler than the one whose
//! checks apply to the path it ends up naming. Browsers and HTTP libraries
//! normalise dot segments before sending, so a request that still carries one
//! is not from the app. Refusing it before routing makes every route and the
//! catch-all agree on one reading of the path.

use actix_web::{
    body::{BoxBody, MessageBody},
    dev::{ServiceRequest, ServiceResponse},
    middleware::Next,
    Error, HttpResponse,
};

/// Whether one raw path segment is `.` or `..`, including percent-encoded
/// dots (`%2e`, `%2E`) in any mix, such as `.%2e`.
fn is_dot_segment(segment: &str) -> bool {
    let mut dots = 0;
    let mut rest = segment;
    while !rest.is_empty() {
        if let Some(tail) = rest.strip_prefix('.') {
            rest = tail;
        } else if rest.len() >= 3
            && rest.is_char_boundary(3)
            && rest[..3].eq_ignore_ascii_case("%2e")
        {
            rest = &rest[3..];
        } else {
            return false;
        }
        dots += 1;
    }
    dots == 1 || dots == 2
}

/// Whether the raw path contains a `.` or `..` segment.
pub(crate) fn has_dot_segment(raw_path: &str) -> bool {
    raw_path.split('/').any(is_dot_segment)
}

/// Middleware: answers 400 to a path with a dot segment, before routing.
pub(crate) async fn reject_dot_segments(
    req: ServiceRequest,
    next: Next<impl MessageBody + 'static>,
) -> Result<ServiceResponse<BoxBody>, Error> {
    if has_dot_segment(req.uri().path()) {
        let response =
            HttpResponse::BadRequest().body("Path segments '.' and '..' are not allowed");
        return Ok(req.into_response(response).map_into_boxed_body());
    }

    next.call(req).await.map(|res| res.map_into_boxed_body())
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::{middleware::from_fn, test as actix_test, web, App};

    #[test]
    fn detects_dot_segments() {
        for path in [
            "/.",
            "/./x",
            "/a/../x",
            "/%2e/x",
            "/%2E/x",
            "/%2e%2e/x",
            "/.%2e/x",
            "/%2E./x",
            "/a/..",
            "/a/%2e%2E/b",
            "/..",
            "./x",
        ] {
            assert!(has_dot_segment(path), "{path} should be refused");
        }
    }

    #[test]
    fn allows_ordinary_paths() {
        for path in [
            "/",
            "/x",
            "/.well-known/x",
            "/a.b/c",
            "/...",
            "/a/.../b",
            "/%2e%2e%2e",
            "/file.txt",
            "/download/files/ab.cd",
            "/x%2fy",
            "/%e2%80%a6",
            "/http://example.com/a.b",
        ] {
            assert!(!has_dot_segment(path), "{path} should pass");
        }
    }

    #[actix_rt::test]
    async fn middleware_answers_400_before_routing() {
        let app = actix_test::init_service(
            App::new()
                .wrap(from_fn(reject_dot_segments))
                .route("/x", web::to(|| async { "ok" }))
                .default_service(web::to(|| async { "fallback" })),
        )
        .await;

        let ok =
            actix_test::call_service(&app, actix_test::TestRequest::get().uri("/x").to_request())
                .await;
        assert_eq!(ok.status(), 200);

        for uri in ["/./x", "/a/../x", "/%2e/x", "/%2E%2e/x", "/..", "/x/."] {
            let resp = actix_test::call_service(
                &app,
                actix_test::TestRequest::get().uri(uri).to_request(),
            )
            .await;
            assert_eq!(resp.status(), 400, "{uri}");
        }
    }
}
