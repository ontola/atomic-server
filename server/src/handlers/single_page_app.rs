use std::fmt::Display;
use std::fmt::Formatter;

use crate::{appstate::AppState, errors::AtomicServerResult};
use actix_web::HttpResponse;

/// Returns the atomic-data-browser single page application
#[tracing::instrument(skip(appstate))]
pub async fn single_page(
    appstate: actix_web::web::Data<AppState>,
    path: actix_web::web::Path<String>,
    req: actix_web::HttpRequest,
    context: crate::context::RequestContext,
) -> AtomicServerResult<HttpResponse> {
    let origin = context.origin.clone();
    let store = appstate.store.clone_with_url(origin.clone());
    let template = include_str!(concat!(env!("ATOMIC_ASSETS_DIR"), "/index.html"));
    let csp_nonce = generate_nonce().map_err(|_e| "Failed to generate nonce")?;
    let subject = if path.as_str() == "app/show" {
        shown_subject(&store, req.query_string())
    } else {
        Some(format!("{}/{}", origin, path).into())
    };
    let resource_response = match &subject {
        Some(subject) => store
            .get_resource_extended(subject, true, &ForAgent::Public)
            .await
            .ok(),
        None => None,
    };
    let meta_tags = resource_response
        .map(|response| MetaTags::from_resource_response(response, &origin))
        .unwrap_or_default();

    // A vanity host is itself the entry point for the Drive bound to it. The
    // JSON endpoint already resolves `/` through the host -> Drive mapping,
    // but the SPA needs the same answer synchronously on its first render.
    // Without it, a fresh origin has no Agent yet and the generic root route
    // sends the visitor to the managed portal before it ever requests `/`.
    let mapped_home_drive = match url::Url::parse(&origin)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
    {
        Some(host) => appstate
            .store
            .get_drive_did(&host)
            .await?
            .map(|drive| drive.to_string()),
        None => None,
    };
    let home_drive = appstate
        .config
        .opts
        .home_drive
        .as_deref()
        .or(mapped_home_drive.as_deref());

    let script = format!(
        "<script nonce=\"{}\">{}{}{}</script>",
        csp_nonce,
        home_drive_script(home_drive, &origin),
        sentry_script(appstate.config.opts.sentry_dsn_browser.as_deref()),
        appstate.config.opts.script
    );

    let body = template
        .replace("ATOMICSERVER_NONCE", &csp_nonce)
        .replace("<!-- { inject_html_head } -->", &meta_tags.to_string())
        .replace("<!-- { inject_script } -->", &script);

    let resp = HttpResponse::Ok()
        .content_type("text/html")
        // This prevents the browser from displaying the JSON response upon re-opening a closed tab
        // https://github.com/atomicdata-dev/atomic-server/issues/137
        .insert_header(("Cache-Control", crate::helpers::NO_STORE))
        // Keep document paths and query strings out of same-origin requests too.
        .insert_header(("Referrer-Policy", "strict-origin"))
        .insert_header(("X-Content-Type-Options", "nosniff"))
        .insert_header((
            "Content-Security-Policy",
            spa_csp(
                &csp_nonce,
                &frame_sources(
                    &origin,
                    &appstate.config.get_origin(),
                    &appstate.config.opts,
                ),
                &frame_ancestors(&appstate.config.opts),
            ),
        ))
        .body(body);

    Ok(resp)
}

/// The resource that `/app/show?subject=…` opens, which is how the app links to
/// everything with an Atomic identifier.
///
/// Only one that this server stores: the lookup must never go to another host
/// or the DHT on a visitor's behalf. An http(s) subject is none of these, and a
/// blob is a file rather than a page. The caller reads it as a public visitor,
/// so a private resource looks the same as one that does not exist.
///
/// Spelled `atomic:` whatever the link says, the key the client stores it under.
fn shown_subject(store: &atomic_lib::Db, query: &str) -> Option<atomic_lib::Subject> {
    let (_, raw) =
        url::form_urlencoded::parse(query.as_bytes()).find(|(key, _)| key == "subject")?;
    if !atomic_lib::identifiers::is_atomic_identifier(&raw) {
        return None;
    }
    let subject = atomic_lib::Subject::from_raw(&raw, None);
    let subject = atomic_lib::Subject::from_raw(&subject.pure_id(), None);

    (!subject.is_blob_did() && store.has_stored_resource(&subject)).then_some(subject)
}

/// The app's Content-Security-Policy.
///
/// `frame-src` also governs where a frame the app opened may go afterwards, so
/// it names only this server and the servers the operator listed (see
/// [`frame_sources`]). `frame-ancestors` keeps the app out of other sites'
/// frames, except the sites the operator listed (see [`frame_ancestors`]);
/// the pages that are meant to be embedded (`/form`, published websites) send
/// their own policy. No `img-src`: a document may show images from anywhere.
fn spa_csp(nonce: &str, frame_sources: &str, frame_ancestors: &str) -> String {
    format!(
        "script-src 'nonce-{nonce}' 'wasm-unsafe-eval'; worker-src 'self'; base-uri 'self'; \
         object-src 'none'; frame-src {frame_sources}; frame-ancestors {frame_ancestors}; \
         form-action 'self'"
    )
}

/// Who may show the app in a frame: the app's own origin, and the origins of
/// `--frame-ancestors`. That list was checked at startup; an entry that is
/// not an origin never gets into the header.
fn frame_ancestors(opts: &crate::config::Opts) -> String {
    let listed = crate::config::origin_list(opts.frame_ancestors.as_deref()).unwrap_or_default();
    std::iter::once("'self'".to_string())
        .chain(listed)
        .collect::<Vec<_>>()
        .join(" ")
}

/// What the app may show in a frame: its own origin (`srcdoc` frames need no
/// entry, they are part of the page), `blob:`, and the other names of this
/// same server, since the app loads app and plugin frames from the server its
/// drive is on (`/plugin-ui`). Those are the configured origin when the
/// request came in on another name, and the subdomains of `--base-domain` and
/// `--served-domain-suffix`, on the scheme and port of the request. Other
/// servers are named only when the operator lists them (`--frame-sources`).
fn frame_sources(origin: &str, configured: &str, opts: &crate::config::Opts) -> String {
    // Only what can stand in a header as one source expression.
    let plain = |s: &str, extra: &[u8]| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || extra.contains(&b))
    };
    let mut sources = vec!["'self'".to_string(), "blob:".to_string()];
    let mut add = |source: String| {
        if source != origin && !sources.contains(&source) {
            sources.push(source);
        }
    };

    if plain(configured, b":/[]") {
        add(configured.to_string());
    }

    if let Ok(url) = url::Url::parse(origin) {
        let scheme = url.scheme();
        let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
        let host = url.host_str().unwrap_or_default();
        // Loopback names all reach this one server (see `host_is_served_here`).
        let loopback = (host == "localhost" || host.ends_with(".localhost")).then_some("localhost");
        let suffixes = opts
            .base_domain
            .as_deref()
            .into_iter()
            .chain(
                opts.served_domain_suffix
                    .as_deref()
                    .unwrap_or("")
                    .split(','),
            )
            .chain(loopback);

        for suffix in suffixes {
            let suffix = suffix.trim().trim_start_matches('.').to_ascii_lowercase();

            if plain(&suffix, b"") {
                add(format!("{scheme}://{suffix}{port}"));
                add(format!("{scheme}://*.{suffix}{port}"));
            }
        }
    }

    for listed in crate::config::origin_list(opts.frame_sources.as_deref()).unwrap_or_default() {
        add(listed);
    }

    sources.join(" ")
}

use atomic_lib::agents::ForAgent;
use atomic_lib::storelike::ResourceResponse;
use atomic_lib::urls;
use atomic_lib::Resource;
use atomic_lib::Storelike;

/// A resource whose JSON is larger is left out of the page. It carries the whole
/// edit history, and everything else on the page waits behind it.
const MAX_INITIAL_JSON: usize = 256 * 1024;

/* HTML tags for social media and link previews. Also includes JSON-AD body of the requested resource, if publicly available. */
struct MetaTags {
    description: String,
    title: String,
    image: String,
    json: Option<String>,
}

impl MetaTags {
    pub fn from_resource_response(rr: ResourceResponse, origin: &str) -> Self {
        match rr {
            ResourceResponse::Resource(r) => Self::from_resource(r, origin),
            ResourceResponse::ResourceWithReferenced(ref resource, _) => {
                let mut tags: MetaTags = Self::from_resource(resource.clone(), origin);

                // Turns the resource into JSON-AD and base64 encodes it.
                // TODO: also fetch the parents for extra fast first renders!
                let json = rr
                    .to_json_ad(Some(origin))
                    .ok()
                    .filter(|json| json.len() <= MAX_INITIAL_JSON);

                tags.json = json;

                tags
            }
            ResourceResponse::Redirect(target) => MetaTags {
                description: format!("Redirecting to {}", target),
                title: "Redirecting...".into(),
                image: "".into(),
                json: None,
            },
        }
    }
}

impl MetaTags {
    pub fn from_resource(r: Resource, origin: &str) -> Self {
        let description = if let Ok(d) = r.get(urls::DESCRIPTION) {
            d.to_string()
        } else {
            "Open this resource in your browser to view its contents.".to_string()
        };
        let title = if let Ok(d) = r.get(urls::NAME) {
            d.to_string()
        } else {
            "Atomic Server".to_string()
        };
        let image = if let Ok(d) = r.get(urls::DOWNLOAD_URL) {
            // TODO: check if thefile is actually an image
            d.to_string()
        } else {
            "/default_social_preview.jpg".to_string()
        };
        // TODO: also fetch the parents for extra fast first renders!
        let json = r
            .to_json_ad(Some(origin))
            .ok()
            .filter(|json| json.len() <= MAX_INITIAL_JSON);
        Self {
            description,
            title,
            image,
            json,
        }
    }
}

impl Default for MetaTags {
    fn default() -> Self {
        Self {
            description: "Sign in to view this resource".to_string(),
            title: "Atomic Server".to_string(),
            image: "/default_social_preview.jpg".to_string(),
            json: None,
        }
    }
}

impl Display for MetaTags {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        let description = escape_html(&self.description);
        // `image` is the resource's `downloadUrl`, an ordinary user-settable
        // property, and this page is rendered for public visitors.
        let image = escape_html(&self.image);
        let title = escape_html(&self.title);

        write!(
            f,
            "<meta name=\"description\" content=\"{description}\">
<meta property=\"og:title\" content=\"{title}\">
<meta property=\"og:description\" content=\"{description}\">
<meta property=\"og:image\" content=\"{image}\">
<meta property=\"twitter:card\" content=\"summary_large_image\">
<meta property=\"twitter:title\" content=\"{title}\">
<meta property=\"twitter:description\" content=\"{description}\">
<meta property=\"twitter:image\" content=\"{image}\">"
        )?;
        if let Some(json_unsafe) = &self.json {
            use base64::Engine;
            let json_base64 = base64::engine::general_purpose::STANDARD.encode(json_unsafe);
            write!(
                f,
                "\n<meta property=\"json-ad-initial\" content=\"{}\">",
                json_base64
            )?;
        };
        Ok(())
    }
}

pub(crate) fn escape_html(s: &str) -> String {
    s.replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('&', "&amp;")
        .replace('\'', "&#x27;")
        .replace('"', "&quot;")
        .replace('/', "&#x2F;")
}

/// Declares the configured home Drive to the app, inside the HTML we are
/// already serving.
///
/// The browser must know this before its first render, and it cannot be asked
/// for asynchronously: the Agent lives in IndexedDB, which has no synchronous
/// API, so "is anyone signed in?" is only answerable after an await. A home
/// Drive is shown to everyone regardless of sign-in state, which is exactly
/// what lets the decision be made here — no request, nothing to wait for.
///
/// Empty when unset, which is the default: `/` then keeps sending visitors
/// without an Agent to the welcome flow.
///
/// The subject goes through `serde_json` rather than string interpolation. That
/// alone is not enough: JSON escaping leaves `<` untouched, so a value
/// containing `</script>` would close the tag and everything after it would be
/// markup. Every `<` is therefore rewritten to its unicode escape, which the
/// JS parser reads back as `<` inside the string literal while the HTML parser
/// never sees a tag-closing sequence at all. The value is
/// operator-supplied rather than user-supplied, but it lands inside a script
/// tag either way.
///
/// The subject is resolved against this server's origin before being injected.
///
/// The natural thing to configure for a Drive at the server root is what the
/// store actually holds — `internal:/`. But the browser cannot fetch a bare
/// `internal:` subject: it has no host to send the request to, so it issues no
/// request at all and the page waits forever on "Still loading…", with nothing
/// in the console. Resolving here turns `internal:/` into
/// `https://example.com/`, which the client can fetch, while a `did:ad:`
/// subject resolves to itself and is unaffected.
fn home_drive_script(home_drive: Option<&str>, origin: &str) -> String {
    match home_drive.map(str::trim) {
        Some(drive) if !drive.is_empty() => {
            let resolved = atomic_lib::Subject::from_raw(drive, Some(origin)).resolve(origin);
            match serde_json::to_string(&resolved) {
                Ok(encoded) => {
                    let safe = encoded.replace('<', "\\u003C");
                    format!("window.__ATOMIC_HOME_DRIVE__={safe};")
                }
                Err(_) => String::new(),
            }
        }
        _ => String::new(),
    }
}

/// Hands the front-end its Sentry DSN and environment at runtime, so the same
/// build reports to Sentry only on servers that opted in via
/// `--sentry-dsn-browser`. Empty (no script at all) by default.
fn sentry_script(dsn: Option<&str>) -> String {
    let Some(dsn) = dsn.map(str::trim).filter(|d| !d.is_empty()) else {
        return String::new();
    };
    let environment = std::env::var("SENTRY_ENVIRONMENT").unwrap_or_default();
    let encode = |v: &str| {
        serde_json::to_string(v)
            .map(|e| e.replace('<', "\\u003C"))
            .unwrap_or_else(|_| "\"\"".into())
    };
    format!(
        "window.__ATOMIC_SENTRY__={{dsn:{},environment:{},tunnel:{}}};",
        encode(dsn),
        encode(&environment),
        encode(super::client_reports::TUNNEL_PATH)
    )
}

pub(crate) fn generate_nonce() -> Result<String, ring::error::Unspecified> {
    use base64::{engine::general_purpose, Engine as _};
    use ring::rand::{SecureRandom, SystemRandom};

    let mut nonce_bytes = [0u8; 32];
    let rng = SystemRandom::new();
    rng.fill(&mut nonce_bytes)?;

    Ok(general_purpose::URL_SAFE_NO_PAD.encode(nonce_bytes))
}

#[cfg(test)]
mod test {
    use super::{frame_ancestors, frame_sources, home_drive_script, spa_csp, MetaTags};

    const ORIGIN: &str = "https://example.com";

    #[test]
    fn no_home_drive_by_default() {
        // Every install starts without one; `/` keeps the welcome flow.
        assert_eq!(home_drive_script(None, ORIGIN), "");
        assert_eq!(home_drive_script(Some(""), ORIGIN), "");
        assert_eq!(home_drive_script(Some("   "), ORIGIN), "");
    }

    /// A browser cannot fetch a bare `internal:` subject — it has no host to
    /// send the request to, so it silently issues none and the page hangs on
    /// "Still loading…". `internal:/` is the natural thing to configure for a
    /// Drive at the server root, so resolve it to something fetchable.
    #[test]
    fn root_drive_is_resolved_to_a_fetchable_url() {
        assert_eq!(
            home_drive_script(Some("internal:/"), ORIGIN),
            r#"window.__ATOMIC_HOME_DRIVE__="https://example.com/";"#
        );
        assert!(!home_drive_script(Some("internal:/"), ORIGIN).contains("internal:"));
    }

    #[test]
    fn did_subjects_are_left_alone() {
        // A DID resolves to itself: it is already globally addressable.
        assert_eq!(
            home_drive_script(Some("did:ad:drive:abc"), ORIGIN),
            r#"window.__ATOMIC_HOME_DRIVE__="did:ad:drive:abc";"#
        );
    }

    #[test]
    fn declares_the_configured_drive() {
        assert_eq!(
            home_drive_script(Some("did:ad:drive:abc"), ORIGIN),
            r#"window.__ATOMIC_HOME_DRIVE__="did:ad:drive:abc";"#
        );
        // Whitespace is trimmed before resolution.
        assert_eq!(
            home_drive_script(Some("  internal:/  "), ORIGIN),
            r#"window.__ATOMIC_HOME_DRIVE__="https://example.com/";"#
        );
    }

    #[test]
    fn cannot_break_out_of_the_script_tag() {
        // Operator-supplied, but it still lands inside a <script>. JSON escaping
        // alone leaves `<` intact, so `</script>` would end the element early.
        let out = home_drive_script(Some(r#"a"</script><script>alert(1)</script>"#), ORIGIN);
        assert!(
            !out.contains("</script>"),
            "closed the script tag early: {out}"
        );
        assert!(
            !out.contains('<'),
            "left a raw `<` in the script body: {out}"
        );
        assert!(
            out.starts_with("window.__ATOMIC_HOME_DRIVE__=\""),
            "should still be a plain string assignment: {out}"
        );
    }

    fn opts(args: &[&str]) -> crate::config::Opts {
        use clap::Parser;

        crate::config::Opts::parse_from(
            std::iter::once("atomic-server").chain(args.iter().copied()),
        )
    }

    /// The page may only show frames from this server, may not be framed by
    /// another site, and may only post forms to itself.
    #[test]
    fn csp_limits_frames_and_forms_to_this_server() {
        let sources = frame_sources("https://example.com", "https://example.com", &opts(&[]));
        assert_eq!(sources, "'self' blob:");

        let ancestors = frame_ancestors(&opts(&[]));
        assert_eq!(ancestors, "'self'");

        assert_eq!(
            spa_csp("n0nce", &sources, &ancestors),
            "script-src 'nonce-n0nce' 'wasm-unsafe-eval'; worker-src 'self'; base-uri 'self'; \
             object-src 'none'; frame-src 'self' blob:; frame-ancestors 'self'; form-action 'self'"
        );
    }

    /// An operator can name the sites that may show the app in a frame, and
    /// the other servers whose frames the app may show. Nothing else changes.
    #[test]
    fn csp_adds_the_origins_the_operator_listed() {
        let opts = opts(&[
            "--frame-ancestors",
            "http://homeassistant.local:8123, https://Portal.example.com/",
            "--frame-sources",
            "https://atomic.example.org,http://192.168.1.10:9883",
        ]);
        let sources = frame_sources("https://example.com", "https://example.com", &opts);
        let ancestors = frame_ancestors(&opts);

        assert_eq!(
            spa_csp("n0nce", &sources, &ancestors),
            "script-src 'nonce-n0nce' 'wasm-unsafe-eval'; worker-src 'self'; base-uri 'self'; \
             object-src 'none'; \
             frame-src 'self' blob: https://atomic.example.org http://192.168.1.10:9883; \
             frame-ancestors 'self' http://homeassistant.local:8123 https://portal.example.com; \
             form-action 'self'"
        );
    }

    /// Only origins get into the header. Anything else is refused when the
    /// configuration is read, and is left out here.
    #[test]
    fn listed_origins_must_be_origins() {
        use crate::config::origin_list;

        assert_eq!(origin_list(None), Ok(vec![]));
        assert_eq!(origin_list(Some(" , ")), Ok(vec![]));
        assert_eq!(
            origin_list(Some(
                "https://a.example, https://a.example/,http://b.example:8080"
            )),
            Ok(vec![
                "https://a.example".to_string(),
                "http://b.example:8080".to_string()
            ])
        );
        for bad in [
            "*",
            "'none'",
            "a.example",
            "https:",
            "ftp://a.example",
            "https://a.example/path",
            "https://a.example?x=1",
            "https://user@a.example",
            "https://a.example; script-src *",
            "https://a.example https://b.example",
        ] {
            assert!(origin_list(Some(bad)).is_err(), "{bad:?} was accepted");
            let opts = opts(&["--frame-ancestors", bad, "--frame-sources", bad]);
            assert_eq!(frame_ancestors(&opts), "'self'", "{bad:?}");
            assert_eq!(
                frame_sources("https://example.com", "https://example.com", &opts),
                "'self' blob:",
                "{bad:?}"
            );
        }
    }

    /// A drive can be reached under another name of this server than the one
    /// the page came from; its app frames load from there.
    #[test]
    fn frame_sources_cover_the_servers_other_names() {
        let opts = opts(&[
            "--base-domain",
            "example.com",
            "--served-domain-suffix",
            "example.org, .Example.net",
        ]);

        assert_eq!(
            frame_sources("https://acme.example.com", "https://example.com", &opts),
            "'self' blob: https://example.com https://*.example.com \
             https://example.org https://*.example.org https://example.net https://*.example.net"
        );
        // Local names share the request's port.
        assert_eq!(
            frame_sources(
                "http://localhost:9883",
                "http://localhost:9883",
                &self::opts(&[])
            ),
            "'self' blob: http://*.localhost:9883"
        );
    }

    /// Configuration ends up in a header, so only plain host names get in.
    #[test]
    fn frame_sources_skip_what_is_not_a_host_name() {
        let opts = opts(&["--served-domain-suffix", "example.org; script-src *,*,a b"]);

        assert_eq!(
            frame_sources("https://example.com", "https://example.com/;x", &opts),
            "'self' blob:"
        );
    }

    #[test]
    // Malicious test: try escaping html and adding script tag
    fn evil_meta_tags() {
        let html = MetaTags {
            description: "\"<script>alert('evil')</script>\"".to_string(),
            ..Default::default()
        }
        .to_string();
        println!("{}", html);
        assert!(!html.contains("<script>"));
    }
}

#[cfg(test)]
mod sentry_script_tests {
    use super::sentry_script;

    #[test]
    fn empty_without_dsn() {
        assert_eq!(sentry_script(None), "");
        assert_eq!(sentry_script(Some("  ")), "");
    }

    #[test]
    fn escapes_html_in_values() {
        let out = sentry_script(Some("https://k@o.ingest.sentry.io/1</script>"));
        assert!(out.starts_with("window.__ATOMIC_SENTRY__={dsn:\"https://k@o.ingest.sentry.io/1"));
        assert!(!out.contains("</script>"));
        assert!(out.contains("\\u003C/script>"));
    }
}
