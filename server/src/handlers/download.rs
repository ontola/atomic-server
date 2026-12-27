use crate::{
    appstate::AppState, context::RequestContext, errors::AtomicServerResult,
    helpers::get_client_agent,
};
use actix_web::http::header::{ContentDisposition, DispositionType};
use actix_web::{web, HttpRequest, HttpResponse};
use atomic_lib::storelike::Query;
use atomic_lib::{urls, Resource, Storelike, Subject, Value};

use serde::Deserialize;
#[cfg(feature = "img")]
use std::collections::HashSet;

#[serde_with::serde_as]
#[serde_with::skip_serializing_none]
#[derive(Deserialize, Debug)]
pub struct DownloadParams {
    pub q: Option<f32>,
    pub w: Option<u32>,
    pub f: Option<String>,
}

const DEFAULT_MIMETYPE: &str = "application/octet-stream";

/// Downloads the File of the Resource that matches the same URL minus the `/download` path.
#[tracing::instrument(skip(appstate, req))]
pub async fn handle_download(
    path: Option<web::Path<String>>,
    appstate: web::Data<AppState>,
    params: web::Query<DownloadParams>,
    req: actix_web::HttpRequest,
) -> AtomicServerResult<HttpResponse> {
    let headers = req.headers();
    let origin = RequestContext::new(&req, &appstate).origin;
    let store = &appstate.store;

    let subject_path = if let Some(pth) = path {
        format!("/{}", pth)
    } else {
        // There is no end string, so It's the root of the URL, the base URL!
        return Err("Put `/download` in front of an File URL to download it.".into());
    };

    // Content-addressed URLs identify blob bytes, not a File resource at
    // `/files/<hash>`. This remains true when requesting an image rendition:
    // uploads have DID resources, and peers can hold the blob without metadata.
    // The mimetype is not carried by the hash alone, so it is recovered from
    // any File resource sharing this `internalId` — falling back to
    // `application/octet-stream` only when none exists (see
    // `mimetype_by_internal_id`; without the real mimetype, `nosniff` makes
    // browsers refuse to render an uploaded SVG inline).
    if let Some(hash_hex) = subject_path.strip_prefix("/files/") {
        if hash_hex.len() == 64 && hex::decode(hash_hex).is_ok() {
            let (bytes, mimetype) = match blob_by_hash_hex(hash_hex, &appstate).await? {
                Some(bytes) => (
                    Some(bytes),
                    mimetype_by_internal_id(hash_hex, &appstate).await,
                ),
                None => match chunked_file_by_internal_id(hash_hex, &appstate).await? {
                    Some(file) => (
                        Some(reconstruct_file_bytes(&file, &appstate).await?),
                        mimetype_of(&file),
                    ),
                    None => (None, DEFAULT_MIMETYPE.to_string()),
                },
            };
            let bytes = bytes.ok_or_else(|| {
                atomic_lib::errors::AtomicError::not_found(format!("Blob not found: {hash_hex}"))
            })?;
            if params.q.is_none() && params.w.is_none() && params.f.is_none() {
                return Ok(immutable(user_blob_response(mimetype, bytes)));
            }
            let hash_bytes = hex::decode(hash_hex).expect("validated hash");
            return serve_processed_image(&bytes, &hash_bytes, &params, &appstate, mimetype)
                .await
                .map(immutable);
        }
    }

    let subject = atomic_lib::Subject::from_raw(&subject_path, None);

    // Support did:ad:blob: subjects directly in /download
    if subject.is_blob_did() {
        if let Some(hash_hex) = subject.blob_hash_hex() {
            if let Some(bytes) = blob_by_hash_hex(hash_hex, &appstate).await? {
                let mimetype = mimetype_by_internal_id(hash_hex, &appstate).await;

                return Ok(user_blob_response(mimetype, bytes));
            }
        }
    }

    let resolved_subject = subject.resolve(&origin);

    let for_agent = get_client_agent(headers, &appstate, &resolved_subject).await?;
    tracing::info!("handle_download: {}", resolved_subject);

    let resource = store
        .get_resource_extended(&resolved_subject.into(), false, &for_agent)
        .await?
        .to_single();

    download_file_handler_partial(&resource, &req, &params, &appstate).await
}

/// A content-addressed answer (`/download/files/<hash>`, with or without image
/// params) never changes, and needs no rights to read: let the browser keep
/// it. Without this every page that showed an image fetched it again, so
/// images in a reopened document popped in late (worst in the app, where each
/// open is a fresh web view).
fn immutable(mut response: HttpResponse) -> HttpResponse {
    if response.status().is_success() {
        response.headers_mut().insert(
            actix_web::http::header::CACHE_CONTROL,
            actix_web::http::header::HeaderValue::from_static(
                "public, max-age=31536000, immutable",
            ),
        );
    }
    response
}

/// Serves user-uploaded blob bytes as a forced download rather than rendering
/// inline. The stored `mimetype` is attacker-controlled at upload time (e.g.
/// `text/html`, `image/svg+xml`); with no Content-Disposition/nosniff, a
/// browser opening the download link would render an uploaded script
/// same-origin, reading the session cookie and the Agent's private key out of
/// IndexedDB. Forcing `attachment` + `nosniff` closes that off; it doesn't
/// affect legitimate inline use (e.g. `<img>` embedding), since
/// Content-Disposition only governs top-level navigation, not embedded
/// resource fetches.
fn user_blob_response(content_type: impl AsRef<str>, bytes: Vec<u8>) -> HttpResponse {
    HttpResponse::Ok()
        .content_type(content_type.as_ref())
        .insert_header((
            actix_web::http::header::CONTENT_DISPOSITION,
            ContentDisposition {
                disposition: DispositionType::Attachment,
                parameters: vec![],
            },
        ))
        .insert_header((
            actix_web::http::header::HeaderName::from_static("x-content-type-options"),
            actix_web::http::header::HeaderValue::from_static("nosniff"),
        ))
        .body(bytes)
}

/// Look up a blob by its hex-encoded BLAKE3 hash. Returns `None` if the input
/// is not a 64-char hex string or no blob is stored under that hash.
async fn blob_by_hash_hex(
    hash_hex: &str,
    appstate: &AppState,
) -> AtomicServerResult<Option<Vec<u8>>> {
    if hash_hex.len() != 64 {
        return Ok(None);
    }
    let Ok(hash_bytes) = hex::decode(hash_hex) else {
        return Ok(None);
    };
    Ok(appstate.store.get_blob(&hash_bytes).await?)
}

/// The bytes of a File: concatenated chunk blobs when it is chunked (its `chunks`
/// property is a non-empty ordered list of `did:ad:blob:` refs), otherwise the
/// single blob referenced by `internalId`.
async fn reconstruct_file_bytes(
    resource: &Resource,
    appstate: &AppState,
) -> AtomicServerResult<Vec<u8>> {
    if let Ok(Value::ResourceArray(chunks)) = resource.get(urls::CHUNKS) {
        if !chunks.is_empty() {
            let mut out = Vec::new();

            for chunk in chunks {
                let did = chunk.to_string();
                let subject = Subject::from(did.as_str());
                let hash_hex = subject
                    .blob_hash_hex()
                    .ok_or_else(|| format!("Invalid chunk reference: {did}"))?;
                let Some(bytes) = blob_by_hash_hex(hash_hex, appstate).await? else {
                    // A backup can bring such a file back as one blob.
                    if let Some(whole) = resource.blob_hash() {
                        if let Some(bytes) = appstate.store.get_blob(&whole).await? {
                            return Ok(bytes);
                        }
                    }
                    return Err(atomic_lib::errors::AtomicError::not_found(
                        "This server does not have all of this file yet.".to_string(),
                    )
                    .into());
                };
                out.extend_from_slice(&bytes);
            }

            return Ok(out);
        }
    }

    let internal_id = resource
        .get(urls::INTERNAL_ID)
        .map_err(|e| format!("Internal ID of file could not be resolved. {}", e))?
        .to_string();
    let hash_bytes = hex::decode(&internal_id)
        .map_err(|_| format!("File internalId is not hex: {}", internal_id))?;
    if hash_bytes.len() != 32 {
        return Err(format!(
            "File internalId is not a 32-byte BLAKE3 hash: {}",
            internal_id
        )
        .into());
    }

    appstate.store.get_blob(&hash_bytes).await?.ok_or_else(|| {
        atomic_lib::errors::AtomicError::not_found(format!("Blob not found: {internal_id}")).into()
    })
}

/// Every File resource whose whole-file `internalId` is this hash. Lets the
/// content-addressed `/download/files/{hash}` route recover the metadata
/// (mimetype, chunk list) that the hash alone does not carry. More than one
/// File can share a hash — the same bytes uploaded twice are stored once.
async fn files_by_internal_id(
    hash_hex: &str,
    appstate: &AppState,
) -> AtomicServerResult<Vec<Resource>> {
    let result = appstate
        .store
        .query(&Query::new_prop_val(urls::INTERNAL_ID, hash_hex))
        .await?;

    Ok(result.resources)
}

/// Find a chunked File by its whole-file `internalId`, so the content-addressed
/// URL works for chunked files (whose whole-file blob is never stored).
/// `None` if no such chunked File.
async fn chunked_file_by_internal_id(
    hash_hex: &str,
    appstate: &AppState,
) -> AtomicServerResult<Option<Resource>> {
    Ok(files_by_internal_id(hash_hex, appstate)
        .await?
        .into_iter()
        .find(|r| matches!(r.get(urls::CHUNKS), Ok(Value::ResourceArray(c)) if !c.is_empty())))
}

/// The File's stored `mimetype`, or `application/octet-stream` when it has none.
fn mimetype_of(resource: &Resource) -> String {
    resource
        .get(urls::MIMETYPE)
        .map(|v| v.to_string())
        .unwrap_or_else(|_| DEFAULT_MIMETYPE.to_string())
}

/// The mimetype of the File whose `internalId` is this hash.
///
/// The content-addressed routes are handed nothing but a hash, but they must
/// still answer with the real mimetype: `user_blob_response` sets `nosniff`, so
/// an `application/octet-stream` answer makes the browser refuse to render the
/// bytes in an `<img>` — which is exactly how every client-uploaded file is
/// referenced, since `downloadURL` points at `/download/files/{hash}`.
async fn mimetype_by_internal_id(hash_hex: &str, appstate: &AppState) -> String {
    let Ok(files) = files_by_internal_id(hash_hex, appstate).await else {
        return DEFAULT_MIMETYPE.to_string();
    };

    // Duplicate uploads of the same bytes all carry the same mimetype, so any
    // File that has one answers for the hash; skip those that don't.
    files
        .iter()
        .find_map(|f| f.get(urls::MIMETYPE).ok().map(|v| v.to_string()))
        .unwrap_or_else(|| DEFAULT_MIMETYPE.to_string())
}

pub async fn download_file_handler_partial(
    resource: &Resource,
    _req: &HttpRequest,
    params: &web::Query<DownloadParams>,
    appstate: &AppState,
) -> AtomicServerResult<HttpResponse> {
    let bytes = reconstruct_file_bytes(resource, appstate).await?;

    // The source hash for the image-rendition cache key is the whole-file hash.
    let internal_id = resource
        .get(urls::INTERNAL_ID)
        .map(|v| v.to_string())
        .unwrap_or_default();
    let hash_bytes = hex::decode(&internal_id).unwrap_or_default();

    let mimetype = mimetype_of(resource);

    // No params: serve the original bytes verbatim.
    if params.q.is_none() && params.w.is_none() && params.f.is_none() {
        return Ok(user_blob_response(mimetype, bytes));
    }

    // With image params: serve a processed rendition. Cache it in the blob backend
    // under a deterministic synthetic hash so future requests with the same
    // params hit the cache and any peer that has produced the same rendition
    // can serve it content-addressably.
    serve_processed_image(&bytes, &hash_bytes, params, appstate, mimetype).await
}

#[cfg(feature = "img")]
async fn serve_processed_image(
    source_bytes: &[u8],
    source_hash: &[u8],
    params: &web::Query<DownloadParams>,
    appstate: &AppState,
    _original_mimetype: String,
) -> AtomicServerResult<HttpResponse> {
    use crate::handlers::image::{is_image_bytes, process_image_bytes};

    let quantized = quantize_params(params);
    let params = &quantized;
    let format = get_format(params)?;
    let cache_key = processed_cache_key(source_hash, &format, params);

    // A rendition that exists is served as is and needs no permit.
    if let Some(cached) = appstate.store.get_blob(&cache_key).await? {
        return Ok(user_blob_response(mimetype_for(&format), cached));
    }

    // Decoding and encoding are CPU work: a few at a time, off the request
    // threads. A request that finds no free slot in time is told to come back.
    let Some(permit) = encode_limiter().acquire().await else {
        return Ok(encoder_busy_response());
    };
    // Another request may have produced this rendition while we waited.
    if let Some(cached) = appstate.store.get_blob(&cache_key).await? {
        return Ok(user_blob_response(mimetype_for(&format), cached));
    }

    let source = source_bytes.to_vec();
    let owned = DownloadParams {
        q: params.q,
        w: params.w,
        f: params.f.clone(),
    };
    let encode_format = format.clone();
    // The slot belongs to the encode, not to this request: a request that
    // goes away leaves the blocking work running, and the slot stays taken
    // until that work ends.
    let encoded = run_with_permit(permit, move || {
        if !is_image_bytes(&source) {
            return Err("Quality or width parameters are only supported for image files".into());
        }
        process_image_bytes(&source, &owned, &encode_format)
    })
    .await
    .map_err(|e| format!("Image encoder task failed: {e}"))??;
    appstate.store.put_blob(&cache_key, &encoded).await?;

    Ok(user_blob_response(mimetype_for(&format), encoded))
}

/// Bounds how many renditions are encoded at once. Holding a permit is what
/// allows an encode; a caller that gets none within `wait` gives up. The
/// permit is owned, so it can travel with the work (see [`run_with_permit`]).
#[cfg(feature = "img")]
struct EncodeLimiter {
    permits: std::sync::Arc<tokio::sync::Semaphore>,
    wait: std::time::Duration,
}

#[cfg(feature = "img")]
impl EncodeLimiter {
    fn new(at_once: usize, wait: std::time::Duration) -> Self {
        Self {
            permits: std::sync::Arc::new(tokio::sync::Semaphore::new(at_once.max(1))),
            wait,
        }
    }

    async fn acquire(&self) -> Option<tokio::sync::OwnedSemaphorePermit> {
        tokio::time::timeout(self.wait, self.permits.clone().acquire_owned())
            .await
            .ok()?
            .ok()
    }
}

/// Runs `work` on the blocking pool and gives `permit` back when `work`
/// ends, whether or not anyone still waits for the result.
#[cfg(feature = "img")]
fn run_with_permit<T: Send + 'static>(
    permit: tokio::sync::OwnedSemaphorePermit,
    work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
}

/// How long a rendition request waits for a free encoder before it is turned
/// away, and what `Retry-After` it is then given (seconds).
#[cfg(feature = "img")]
const ENCODE_WAIT: std::time::Duration = std::time::Duration::from_secs(2);
#[cfg(feature = "img")]
const ENCODE_RETRY_AFTER_SECS: u64 = 2;

/// The node's encoder slots: half its cores, at least one, at most four.
#[cfg(feature = "img")]
fn encode_limiter() -> &'static EncodeLimiter {
    static LIMITER: std::sync::OnceLock<EncodeLimiter> = std::sync::OnceLock::new();
    LIMITER.get_or_init(|| {
        let cores = std::thread::available_parallelism().map_or(2, std::num::NonZeroUsize::get);
        EncodeLimiter::new((cores / 2).clamp(1, 4), ENCODE_WAIT)
    })
}

/// `503` with `Retry-After`: every encoder slot is taken. The original is
/// still available without image parameters.
#[cfg(feature = "img")]
fn encoder_busy_response() -> HttpResponse {
    HttpResponse::ServiceUnavailable()
        .insert_header((
            actix_web::http::header::RETRY_AFTER,
            ENCODE_RETRY_AFTER_SECS.to_string(),
        ))
        .insert_header((actix_web::http::header::CACHE_CONTROL, "no-store"))
        .body("Image renditions are busy, try again shortly")
}

/// Embedded builds (the desktop app) have no image encoder. A client asking for
/// a smaller or AVIF rendition is better served by the original than by a 500
/// the browser cannot fall back from.
#[cfg(not(feature = "img"))]
async fn serve_processed_image(
    source_bytes: &[u8],
    _source_hash: &[u8],
    _params: &web::Query<DownloadParams>,
    _appstate: &AppState,
    original_mimetype: String,
) -> AtomicServerResult<HttpResponse> {
    Ok(user_blob_response(original_mimetype, source_bytes.to_vec()))
}

/// Deterministic 32-byte cache key for a processed rendition. Same source
/// hash + same params => same key on every server, so the rendition is
/// content-addressable across the mesh.
#[cfg(feature = "img")]
fn processed_cache_key(source_hash: &[u8], format: &str, params: &DownloadParams) -> [u8; 32] {
    let canonical = format!(
        "processed|hash={}|f={}|q={}|w={}",
        hex::encode(source_hash),
        format,
        params.q.map(|q| q.to_string()).unwrap_or_default(),
        params.w.map(|w| w.to_string()).unwrap_or_default(),
    );
    *blake3::hash(canonical.as_bytes()).as_bytes()
}

/// The widths a rendition is produced at. A request gets the first one that is
/// at least as wide as it asked for; wider requests get the last. The sizes
/// `@tomic/react`'s `Image` asks for are all on the list.
#[cfg(feature = "img")]
const RENDITION_WIDTHS: [u32; 10] = [100, 200, 300, 500, 800, 1200, 1600, 2000, 3000, 4096];
/// The qualities a rendition is produced at. A request gets the nearest one.
#[cfg(feature = "img")]
const RENDITION_QUALITIES: [f32; 6] = [30.0, 45.0, 60.0, 75.0, 90.0, 100.0];

/// Snap the rendition parameters onto a small grid before they reach either
/// the encoder or the cache key. Renditions are persisted per distinct
/// parameter set and nothing evicts them, and each one costs an encode, so
/// the number of distinct renditions of one image has to be small whatever
/// the query string says. On the grid there are at most 7 x 11 per format
/// (each parameter may also be left out).
#[cfg(feature = "img")]
fn quantize_params(params: &DownloadParams) -> DownloadParams {
    let q = params.q.map(|q| {
        let q = if q.is_finite() { q } else { 75.0 };
        RENDITION_QUALITIES
            .into_iter()
            .min_by(|a, b| (a - q).abs().total_cmp(&(b - q).abs()))
            .unwrap_or(75.0)
    });
    let w = params.w.map(|w| {
        RENDITION_WIDTHS
            .into_iter()
            .find(|step| *step >= w)
            .unwrap_or(RENDITION_WIDTHS[RENDITION_WIDTHS.len() - 1])
    });
    DownloadParams {
        q,
        w,
        f: params.f.clone(),
    }
}

#[cfg(feature = "img")]
fn mimetype_for(format: &str) -> &'static str {
    match format {
        "webp" => "image/webp",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

#[cfg(feature = "img")]
fn get_format(params: &DownloadParams) -> AtomicServerResult<String> {
    let supported_compression_formats: HashSet<String> =
        HashSet::from_iter(vec!["webp".to_string(), "avif".to_string()]);

    let format = params.f.clone().unwrap_or("webp".to_string());
    if !supported_compression_formats.contains(&format) {
        return Err("Unsupported format".into());
    }

    Ok(format)
}

#[cfg(all(test, feature = "img"))]
mod tests {
    use super::*;

    fn quantized(q: Option<f32>, w: Option<u32>) -> (Option<f32>, Option<u32>) {
        let out = quantize_params(&DownloadParams { q, w, f: None });
        (out.q, out.w)
    }

    /// Whatever is asked for, the parameters that reach the encoder and the
    /// cache key come from a short list.
    #[test]
    fn rendition_parameters_land_on_a_small_grid() {
        let mut seen = std::collections::HashSet::new();
        for w in (0..=10_000).step_by(7).chain([u32::MAX]) {
            for q in [
                -5.0, 0.0, 0.4, 33.3, 44.0, 59.6, 60.0, 61.2, 70.1, 88.0, 99.9, 1e9,
            ] {
                let (q, w) = quantized(Some(q), Some(w));
                seen.insert((q.map(f32::to_bits), w));
            }
        }
        for q in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let (q, _) = quantized(Some(q), None);
            assert!(RENDITION_QUALITIES.contains(&q.unwrap()));
        }
        assert_eq!(
            seen.len(),
            RENDITION_WIDTHS.len() * RENDITION_QUALITIES.len(),
            "every combination is on the grid, and nothing else is"
        );
        assert!(seen.iter().all(|(q, w)| {
            RENDITION_QUALITIES.contains(&f32::from_bits(q.unwrap()))
                && RENDITION_WIDTHS.contains(&w.unwrap())
        }));
    }

    /// The sizes and quality the `Image` component asks for are served as asked.
    #[test]
    fn client_renditions_keep_their_parameters() {
        for w in [100, 300, 500, 800, 1200, 1600, 2000] {
            assert_eq!(quantized(Some(60.0), Some(w)), (Some(60.0), Some(w)));
        }
        // In between: never narrower than asked, nearest quality.
        assert_eq!(quantized(Some(64.0), Some(64)), (Some(60.0), Some(100)));
        assert_eq!(quantized(Some(80.0), Some(501)), (Some(75.0), Some(800)));
        assert_eq!(
            quantized(Some(100.0), Some(9000)),
            (Some(100.0), Some(4096))
        );
        // A parameter that was left out stays out.
        assert_eq!(quantized(None, None), (None, None));
    }

    /// No more encodes run at once than there are permits; a caller that
    /// cannot get one in time is refused rather than queued without end.
    #[tokio::test]
    async fn encode_permits_are_limited() {
        let limiter = EncodeLimiter::new(2, std::time::Duration::from_millis(20));
        let first = limiter.acquire().await.expect("a free slot");
        let _second = limiter.acquire().await.expect("a second free slot");
        assert!(
            limiter.acquire().await.is_none(),
            "a third encode must wait and then be refused"
        );
        drop(first);
        assert!(
            limiter.acquire().await.is_some(),
            "a released slot is reusable"
        );

        // Zero is not a usable limit.
        let one = EncodeLimiter::new(0, std::time::Duration::from_millis(20));
        assert!(one.acquire().await.is_some());
    }

    /// A slot stays taken for as long as the blocking work runs, also when
    /// the request that started it no longer waits for the result.
    #[tokio::test]
    async fn encode_permit_is_held_until_the_work_ends() {
        let limiter = EncodeLimiter::new(1, std::time::Duration::from_millis(20));
        let permit = limiter.acquire().await.expect("a free slot");
        let (finish, wait_for_finish) = std::sync::mpsc::channel::<()>();
        let (ended, wait_for_end) = tokio::sync::oneshot::channel::<()>();
        let work = run_with_permit(permit, move || {
            let _ended = ended;
            wait_for_finish.recv().ok();
        });
        // The requester goes away; the work goes on.
        drop(work);
        assert!(
            limiter.acquire().await.is_none(),
            "the slot is still taken while the work runs"
        );

        finish.send(()).unwrap();
        // Resolves when the work returns; the slot is given back right after.
        let _ = wait_for_end.await;
        let patient = EncodeLimiter {
            permits: limiter.permits.clone(),
            wait: std::time::Duration::from_secs(5),
        };
        assert!(
            patient.acquire().await.is_some(),
            "the slot is free once the work has ended"
        );
    }

    #[test]
    fn busy_encoder_answers_503_with_retry_after() {
        let response = encoder_busy_response();
        assert_eq!(
            response.status(),
            actix_web::http::StatusCode::SERVICE_UNAVAILABLE
        );
        let retry = response
            .headers()
            .get(actix_web::http::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        assert_eq!(retry, Some(ENCODE_RETRY_AFTER_SECS));
    }
}
