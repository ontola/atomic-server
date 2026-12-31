//! Writing as an app, on behalf of the person using it.
//!
//! An app's view runs in the browser, and in Atomic a commit is signed by
//! whoever's key is in the page — which is the user's. So a write from an
//! app's UI was authored by the person, bounded only by what the host page
//! chose to allow. That is the host being polite, not the server refusing.
//!
//! Here the server performs the write instead, signed by the app's own agent
//! and checked against the app's own rights. The bound stops being advisory,
//! the author is the app, and a click in a tab lands the same way a scheduled
//! run does.
//!
//! Reads are deliberately not routed through here. They stay on the session's
//! store, so an app sees what the person looking at it can see. A write
//! persists and is attributable; a read is already on their screen. Proxying
//! reads would also mean a round trip and no cache for every property an app
//! renders.
//!
//! One read is answered here all the same, by [`handle_app_markdown`]: a
//! document's body as Markdown. The converter lives in `atomic_lib`, next to
//! the one that writes a body, so the two cannot drift apart; the read is
//! still bounded by what the person may read.

use std::collections::HashMap;

use actix_web::{web, HttpResponse};
use atomic_lib::Storelike;
use serde_json::Value as Json;

use crate::{
    appstate::AppState,
    errors::{AtomicServerError, AtomicServerResult},
    plugins::apply::{ApplyHost, CreateRequest},
    plugins::store_host::StoreApplyHost,
};

#[derive(serde::Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AppWriteBody {
    pub drive: String,
    pub app: String,
    /// `create`, `save`, `remove`, `destroy`, `setMarkdown` or `importFile`.
    pub op: String,
    pub subject: Option<String>,
    pub parent: Option<String>,
    #[serde(default)]
    pub is_a: Vec<String>,
    #[serde(default)]
    pub prop_vals: HashMap<String, Json>,
    #[serde(default)]
    pub properties: Vec<String>,
    /// `setMarkdown`: the new body of `subject`.
    pub markdown: Option<String>,
    /// `setMarkdown`: only if the body is still this version (a conflict
    /// otherwise, HTTP 409).
    pub if_version: Option<String>,
    /// `importFile`: the HTTPS URL to download into a File under `parent`.
    pub url: Option<String>,
    pub filename: Option<String>,
    pub mime_type: Option<String>,
    /// `importFile`: more hosts that a redirect may go to. The host of `url`
    /// was allowed by whoever sends this.
    #[serde(default)]
    pub import_hosts: Vec<String>,
}

/// The most a file imported from a URL may weigh: what an app may upload.
pub const IMPORT_FILE_MAX_BYTES: usize = 50_000_000;
const IMPORT_URL_MAX_LENGTH: usize = 4096;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppWriteResult {
    /// The subject that exists now. Differs from what was asked for on a
    /// create, because a DID drive mints it from the signature.
    pub subject: String,
}

#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_app_write(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: AppWriteBody = crate::helpers::parse_json(&raw)?;
    let store = &appstate.store;

    // Write rights on the app, which is what sharing one already means: read
    // to open and look, write to use it to change things. Someone given
    // read-only should not be able to add data through the app's buttons.
    //
    // Two checks have to pass, and they are different questions. This one asks
    // whether this person may use the app to write at all. The app's own
    // rights, checked further down, ask where the app may write — so a person
    // who may write the whole drive still cannot make a buggy app escape its
    // own subtree.
    let agent =
        crate::helpers::authorize_plugin_write(&appstate, &req, &context, &raw, &body.app).await?;

    let mut host = StoreApplyHost::for_installation(store, &body.drive, &body.app, agent)
        .await
        .map_err(AtomicServerError::bad_request)?;
    // A frame has no network, and this node must not fetch whatever a frame
    // names: see `import_file`.
    if body.op == "importFile" {
        crate::helpers::enforce_write_rate_limit(&appstate, &req, &host.for_agent)?;
    }
    let subject = perform(&context.origin, &mut host, body).await?;

    Ok(HttpResponse::Ok().json(AppWriteResult { subject }))
}

/// One write as an app, for the person `host` acts for. The one place the
/// operations of `/app-write` are carried out: the endpoint calls it for a
/// view's frame, and a background run (`plugins::background`) for the same
/// module running with nobody's tab open. `host` holds the rights: the
/// person's, and the app agent's and its scopes.
pub(crate) async fn perform(
    origin: &str,
    host: &mut StoreApplyHost,
    body: AppWriteBody,
) -> AtomicServerResult<String> {
    // This is for a directly installed app, not for borrowing an ancestor's
    // identity or opting into the legacy server signer.
    if host
        .signing_as
        .as_ref()
        .is_none_or(|key| key.app != body.app)
    {
        return Err(AtomicServerError::bad_request(
            "This app has no key of its own; connect an identity before writing",
        ));
    }

    match body.op.as_str() {
        "create" => {
            host.create(CreateRequest {
                // Defaults to the app: the one place it may always write, so
                // the only sensible default.
                parent: body.parent.unwrap_or_else(|| body.app.clone()),
                is_a: body.is_a,
                prop_vals: body.prop_vals,
            })
            .await
        }
        "save" => {
            let subject = required(body.subject)?;
            host.set(&subject, body.prop_vals).await.map(|_| subject)
        }
        "remove" => {
            let subject = required(body.subject)?;
            host.remove(&subject, body.properties)
                .await
                .map(|_| subject)
        }
        "destroy" => {
            let subject = required(body.subject)?;
            host.destroy(&subject).await.map(|_| subject)
        }
        // The body of a document, from Markdown. The same rights as `save`.
        "setMarkdown" => {
            let subject = required(body.subject)?;
            let markdown = body
                .markdown
                .ok_or_else(|| AtomicServerError::bad_request("That needs markdown"))?;
            host.set_document_markdown(&subject, &markdown, body.if_version.as_deref())
                .await
                .map(|_| subject)
        }
        "importFile" => {
            let parent = body.parent.unwrap_or_else(|| body.app.clone());
            let url = body
                .url
                .ok_or_else(|| AtomicServerError::bad_request("That needs a url"))?;
            // Before any fetch: the same check as a `create` under `parent`.
            match host.may_write(&parent).await {
                Ok(()) => Ok(import_file(
                    host,
                    origin,
                    &parent,
                    &url,
                    body.filename.as_deref(),
                    body.mime_type.as_deref(),
                    &body.import_hosts,
                )
                .await?),
                Err(refused) => Err(refused),
            }
        }
        other => {
            return Err(AtomicServerError::bad_request(format!(
                "An app cannot {other}",
            )))
        }
    }
    .map_err(|e| {
        let code = host.refusal_code.load(std::sync::atomic::Ordering::Relaxed);
        AtomicServerError::bad_request(e).with_code(code)
    })
}

/// A document's body as Markdown and the version of that body, for `agent`,
/// who must be able to read it. Shared by `/app-document-markdown` and a
/// background run.
pub(crate) async fn document_markdown(
    store: &atomic_lib::Db,
    subject: &str,
    agent: &atomic_lib::agents::ForAgent,
) -> AtomicServerResult<(String, String)> {
    use atomic_lib::document_markdown::{body_version, read_document_markdown};
    let mut resource = crate::helpers::get_own_resource(store, subject).await?;
    atomic_lib::hierarchy::check_read(store, &resource, agent).await?;

    let doc = resource.live_doc()?.doc();
    Ok((read_document_markdown(doc), body_version(doc)))
}

/// Downloads `url` and stores it as a File under `parent`, like an upload.
/// The caller has checked that the app and the person may write `parent`.
///
/// The fetch is `atomic_lib`'s guarded one: HTTPS only, public addresses only
/// (also after each redirect), redirects only on the same host or to one of
/// `hosts`, 45 seconds, at most [`IMPORT_FILE_MAX_BYTES`]. The File is what
/// `/upload` would make of the bytes, signed by the app like its other writes:
/// the app chose to import it.
async fn import_file(
    host: &StoreApplyHost,
    origin: &str,
    parent: &str,
    url: &str,
    filename: Option<&str>,
    mime_type: Option<&str>,
    hosts: &[String],
) -> AtomicServerResult<String> {
    if url.len() > IMPORT_URL_MAX_LENGTH {
        return Err(AtomicServerError::bad_request("File URL is too long"));
    }
    let fetched = fetch_file(url, hosts)
        .await
        .map_err(|e| AtomicServerError::bad_request(e.to_string()))?;
    if fetched.bytes.is_empty() {
        return Err(AtomicServerError::bad_request("The URL returned no bytes"));
    }

    let store = &host.store;
    let filename = import_filename(filename, &fetched.url);
    let mime_type = import_mime_type(mime_type, &fetched.content_type);
    let mut resource = crate::handlers::upload::store_file(
        store,
        origin,
        parent,
        &filename,
        mime_type.as_deref(),
        &fetched.bytes,
    )
    .await?;

    // A File's subject comes from its bytes, so the same bytes may already be
    // a File: this app's own from an earlier import, or someone else's under
    // another parent. Saving over it would move it and rename it. The first
    // is returned as it is. Beside the second this import gets a File of its
    // own under `parent`: the same blob and download address, another subject.
    for attempt in 0..2 {
        match store.get_resource(resource.get_subject()).await {
            Ok(existing) if existing.get(atomic_lib::urls::INTERNAL_ID).is_ok() => {
                if existing
                    .get(atomic_lib::urls::PARENT)
                    .is_ok_and(|held| held.to_string() == parent)
                {
                    return Ok(existing.get_subject().resolve(origin));
                }
                if attempt == 1 {
                    return Err(AtomicServerError::bad_request(
                        "A file with these bytes exists and is not this app's to change",
                    ));
                }
                let own = format!(
                    "{}-{}",
                    resource.get_subject(),
                    &blake3::hash(parent.as_bytes()).to_hex()[..16]
                );
                resource.set_subject(own);
            }
            _ => break,
        }
    }
    host.commit(&mut resource, "could not store the file")
        .await
        .map_err(AtomicServerError::bad_request)?;

    // As `/upload` answers it: the subject a client of this origin uses.
    Ok(resource.get_subject().resolve(origin))
}

/// The guarded download of [`import_file`].
#[cfg(not(test))]
async fn fetch_file(
    url: &str,
    hosts: &[String],
) -> atomic_lib::errors::AtomicResult<atomic_lib::client::helpers::PublicFile> {
    atomic_lib::client::helpers::fetch_public_file(url, IMPORT_FILE_MAX_BYTES, hosts).await
}

/// What a test answers for a URL: the bytes and their MIME type.
#[cfg(test)]
pub(crate) type TestFile = fn(&str) -> Option<(Vec<u8>, &'static str)>;

#[cfg(test)]
thread_local! {
    /// Test builds only: answers an import instead of the network, so a test
    /// can import a file without a public HTTPS server. The guard itself
    /// (`fetch_public_file`) is not touched and has its own tests.
    pub(crate) static TEST_FILES: std::cell::RefCell<Option<TestFile>> =
        const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
async fn fetch_file(
    url: &str,
    hosts: &[String],
) -> atomic_lib::errors::AtomicResult<atomic_lib::client::helpers::PublicFile> {
    let parsed = url::Url::parse(url).map_err(|_| "Invalid file URL")?;
    atomic_lib::client::helpers::check_public_file_url(&parsed)?;
    if let Some((bytes, content_type)) =
        TEST_FILES.with(|files| files.borrow().and_then(|f| f(url)))
    {
        return Ok(atomic_lib::client::helpers::PublicFile {
            bytes,
            content_type: content_type.into(),
            url: parsed,
        });
    }
    atomic_lib::client::helpers::fetch_public_file(url, IMPORT_FILE_MAX_BYTES, hosts).await
}

/// The name the app gave, else the last segment of the URL's path. Only the
/// name: no directories, no control characters, at most 255 bytes.
fn import_filename(given: Option<&str>, url: &url::Url) -> String {
    let from_url = url
        .path_segments()
        .and_then(|mut segments| segments.next_back().map(str::to_string))
        .map(|segment| {
            urlencoding::decode(&segment)
                .map(|s| s.into_owned())
                .unwrap_or(segment)
        });
    let raw = given
        .map(str::to_string)
        .filter(|name| !name.trim().is_empty())
        .or(from_url)
        .unwrap_or_default();
    let last = raw.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut name: String = last.chars().filter(|c| !c.is_control()).collect();
    name = name.trim().trim_matches('.').to_string();
    while name.len() > 255 {
        name.pop();
    }

    if name.is_empty() {
        "file".to_string()
    } else {
        name
    }
}

/// The type the app gave, else what the response said, when either is a
/// plain `type/subtype`. Otherwise it is guessed from the filename.
fn import_mime_type(given: Option<&str>, content_type: &str) -> Option<String> {
    let valid = |value: &str| {
        let value = value.trim().to_ascii_lowercase();
        let ok = value.len() <= 127
            && value.split('/').count() == 2
            && value.split('/').all(|part| {
                !part.is_empty()
                    && part
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "!#$&^_.+-".contains(c))
            });
        ok.then_some(value)
    };

    given.and_then(valid).or_else(|| {
        // What a server says when it does not know says nothing.
        valid(content_type)
            .filter(|t| t != "application/octet-stream" && t != "binary/octet-stream")
    })
}

#[derive(serde::Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct AppMarkdownBody {
    pub subject: String,
}

/// `POST /app-document-markdown`: the rich-text body of `subject` as
/// Markdown, for whoever signed the request and may read it, with the
/// `version` a later `setMarkdown` can name as `ifVersion`. Empty when the
/// resource has no body.
#[tracing::instrument(skip(appstate, raw, req))]
pub async fn handle_app_markdown(
    appstate: web::Data<AppState>,
    raw: web::Bytes,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let body: AppMarkdownBody = crate::helpers::parse_json(&raw)?;
    let store = &appstate.store;
    let agent = crate::helpers::authenticate(&req, &appstate, &context, &raw).await?;
    let (markdown, version) = document_markdown(store, &body.subject, &agent).await?;

    Ok(HttpResponse::Ok()
        .insert_header(("Cache-Control", "no-store"))
        .json(serde_json::json!({ "markdown": markdown, "version": version })))
}

fn required(subject: Option<String>) -> AtomicServerResult<String> {
    subject.ok_or_else(|| AtomicServerError::bad_request("That needs a subject"))
}

#[cfg(test)]
mod import_tests {
    use super::*;

    #[test]
    fn a_filename_is_only_ever_a_name() {
        let url = url::Url::parse("https://e.example/a/b/My%20photo.png?sig=1").unwrap();
        assert_eq!(import_filename(None, &url), "My photo.png");
        assert_eq!(import_filename(Some("  "), &url), "My photo.png");
        assert_eq!(import_filename(Some("../../etc/passwd"), &url), "passwd");
        assert_eq!(
            import_filename(Some("C:\\x\\report.pdf"), &url),
            "report.pdf"
        );
        assert_eq!(import_filename(Some("a\nb.txt"), &url), "ab.txt");
        let bare = url::Url::parse("https://e.example/").unwrap();
        assert_eq!(import_filename(None, &bare), "file");
        assert_eq!(import_filename(Some(".."), &bare), "file");
        assert_eq!(import_filename(Some(&"x".repeat(400)), &bare).len(), 255);
    }

    #[test]
    fn a_mime_type_is_taken_only_when_it_is_one() {
        assert_eq!(
            import_mime_type(Some("Image/PNG"), "text/html").as_deref(),
            Some("image/png")
        );
        assert_eq!(
            import_mime_type(None, "image/jpeg").as_deref(),
            Some("image/jpeg")
        );
        assert_eq!(
            import_mime_type(Some("text/html\r\nX-Evil: 1"), "image/jpeg").as_deref(),
            Some("image/jpeg")
        );
        assert_eq!(import_mime_type(None, "application/octet-stream"), None);
        assert_eq!(import_mime_type(None, ""), None);
    }
}
