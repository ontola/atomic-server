use actix_web::{http::header, HttpResponse};
use base64::{engine::general_purpose, Engine as _};

/// Generates a fresh CSP nonce for an iframe document.
pub(super) fn frame_nonce() -> String {
    use ring::rand::{SecureRandom, SystemRandom};
    let mut bytes = [0u8; 32];
    // Falls back to a fixed (still-functional) value only if the RNG fails,
    // which in practice never happens.
    if SystemRandom::new().fill(&mut bytes).is_err() {
        return "atomic-plugin-nonce".to_string();
    }
    general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// The same sandbox shell is available when the server omits its WASM plugin
/// runtime. It only receives code and a collection port from its parent.
pub(super) fn render_collection_frame() -> HttpResponse {
    let nonce = frame_nonce();
    let body = include_str!("collection_frame.html.txt").replace("__ATOMIC_FRAME_NONCE__", &nonce);

    HttpResponse::Ok()
        .content_type("text/html; charset=utf-8")
        .insert_header((
            header::CONTENT_SECURITY_POLICY,
            collection_frame_csp(&nonce),
        ))
        .body(body)
}

fn collection_frame_csp(nonce: &str) -> String {
    format!(
        "sandbox allow-scripts; default-src 'none'; script-src 'nonce-{nonce}' blob:; \
         style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; \
         base-uri 'none'; object-src 'none'; form-action 'none'"
    )
}

#[cfg(not(feature = "wasm-plugins"))]
#[derive(serde::Deserialize)]
pub struct CollectionFrameQuery {
    format: String,
}

#[cfg(not(feature = "wasm-plugins"))]
pub async fn handle_collection_frame(
    query: actix_web::web::Query<CollectionFrameQuery>,
) -> HttpResponse {
    if query.format == "collection-frame" {
        render_collection_frame()
    } else {
        HttpResponse::NotFound().finish()
    }
}
