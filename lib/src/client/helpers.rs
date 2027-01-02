//! Functions for interacting with an Atomic Server
use crate::{
    agents::Agent,
    commit::sign_message,
    errors::{AtomicError, AtomicErrorType, AtomicResult},
    parse::{parse_json_ad_string, ParseOpts},
    storelike::ResourceResponse,
    Resource, Storelike, Subject,
};

// ---------------------------------------------------------------------------
// SSRF guard for outbound fetches of caller-supplied URLs.
//
// Only `fetch_body_untrusted` (used by the `/import` endpoint,
// which passes a `url` parameter straight through from an unauthenticated
// caller) goes through this guard. Plain `fetch_body`/`fetch_resource`/
// `post_commit` fetch or post to URLs the system itself determined (a
// resource's own subject, a peer/federation target, its own configured server)
// — including, legitimately, `localhost` for same-host client/server round
// trips, which this architecture relies on. Guarding those too breaks that.
//
// Reject loopback, RFC1918/CGNAT, and link-local (incl. the 169.254.169.254
// cloud-metadata endpoint) targets, on the initial request AND on every
// redirect hop, for both domain names and IP literals.
//
// Native reqwest/hyper-util bypasses the DNS resolver entirely for IP-literal
// hosts (connects directly), so a resolver hook alone isn't enough — an
// explicit pre-flight check on every URL (initial + each redirect target)
// catches that case, while `PublicOnlyResolver` additionally filters resolved
// addresses for domain names (closing DNS-rebinding). WASM builds run under
// the browser's own fetch sandboxing and get neither hook.
//
// Replication targets (WebSocket dials) are checked the same way, by
// `ensure_public_url`.
//
// Escape hatch: `ATOMIC_ALLOW_PRIVATE_FETCH=1` disables the guard for
// deployments that intentionally want `/import` or replication to reach
// internal hosts. Secure by default.
/// Whether an outbound request made for someone else must not connect to
/// this address: anything that is not a public unicast address (loopback,
/// private, link-local, CGNAT, reserved and documentation ranges, and IPv6
/// forms that carry an IPv4 address inside them). The one address check
/// shared by the import fetch and the server's plugin egress.
#[cfg(not(target_arch = "wasm32"))]
pub fn ip_is_blocked(ip: std::net::IpAddr) -> bool {
    ssrf_guard::ip_is_blocked(ip)
}

#[cfg(not(target_arch = "wasm32"))]
mod ssrf_guard {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};

    #[cfg(test)]
    thread_local! {
        pub static TEST_ALLOW_PRIVATE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    pub fn allow_private_fetch() -> bool {
        #[cfg(test)]
        if TEST_ALLOW_PRIVATE.with(|c| c.get()) {
            return true;
        }
        static ALLOW: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *ALLOW.get_or_init(|| {
            matches!(
                std::env::var("ATOMIC_ALLOW_PRIVATE_FETCH").as_deref(),
                Ok("1") | Ok("true") | Ok("TRUE")
            )
        })
    }

    fn ipv4_is_blocked(v4: Ipv4Addr) -> bool {
        let o = v4.octets();
        v4.is_loopback()        // 127.0.0.0/8
            || v4.is_private()    // 10/8, 172.16/12, 192.168/16
            || v4.is_link_local() // 169.254.0.0/16 — cloud metadata
            || v4.is_broadcast()  // 255.255.255.255
            || v4.is_unspecified()// 0.0.0.0
            || v4.is_documentation()
            || o[0] == 0 || o[0] >= 224
            || (o[0] == 198 && matches!(o[1], 18 | 19))
            || o[..3] == [192, 0, 0] || o[..3] == [192, 88, 99]
            || (o[0] == 100 && (64..128).contains(&o[1])) // 100.64.0.0/10 CGNAT
    }

    fn ipv6_is_blocked(v6: Ipv6Addr) -> bool {
        if let Some(v4) = v6.to_ipv4_mapped() {
            return ipv4_is_blocked(v4);
        }
        let s = v6.segments();
        // Global unicast only. Exclude documentation and transition prefixes
        // that can route an embedded IPv4 address.
        s[0] & 0xe000 != 0x2000
            || s[0] == 0x2002
            || (s[0] == 0x2001 && (s[1] == 0 || s[1] == 0xdb8))
    }

    pub fn ip_is_blocked(ip: IpAddr) -> bool {
        match ip {
            IpAddr::V4(v4) => ipv4_is_blocked(v4),
            IpAddr::V6(v6) => ipv6_is_blocked(v6),
        }
    }

    /// Validates scheme + (if the host is an IP literal) that it's public.
    /// Domain-name hosts are validated later, at actual connect time, by
    /// `PublicOnlyResolver` — this only needs to catch what the resolver
    /// never sees. Pure / parameterized on `allow_private` so it's testable
    /// without touching process-global env state.
    pub fn preflight(url: &url::Url, allow_private: bool) -> Result<(), String> {
        match url.scheme() {
            "http" | "https" => {}
            other => {
                return Err(format!(
                "Refusing to fetch '{url}': unsupported scheme '{other}' (only http/https allowed)"
            ))
            }
        }

        if allow_private {
            return Ok(());
        }

        // Use the parsed `Host` enum, not `host_str()` — for an IPv6 literal
        // `host_str()` returns the bracketed form (`[::1]`), which
        // `IpAddr::from_str` rejects, silently letting it through a naive
        // string-parse check.
        let blocked_ip = match url.host() {
            Some(url::Host::Ipv4(v4)) => ip_is_blocked(IpAddr::V4(v4)).then_some(IpAddr::V4(v4)),
            Some(url::Host::Ipv6(v6)) => ip_is_blocked(IpAddr::V6(v6)).then_some(IpAddr::V6(v6)),
            _ => None,
        };
        if let Some(ip) = blocked_ip {
            return Err(format!(
                "Refusing to fetch '{url}': target address {ip} is not a public address"
            ));
        }

        Ok(())
    }

    pub fn check_url(url: &url::Url) -> Result<(), String> {
        preflight(url, allow_private_fetch())
    }

    type BoxErr = Box<dyn std::error::Error + Send + Sync>;

    /// Resolves a domain name and filters out any non-public addresses, so a
    /// name that resolves (now, or on a later request — DNS rebinding) to an
    /// internal address can't be connected to. Uses `ToSocketAddrs` (the OS
    /// resolver) since it's the same resolution DNS-rebinding attacks target.
    pub fn resolve_public(host: &str, allow_private: bool) -> std::io::Result<Vec<SocketAddr>> {
        let addrs: Vec<SocketAddr> = (host, 0).to_socket_addrs()?.collect();

        let public: Vec<SocketAddr> = addrs
            .into_iter()
            .filter(|addr| allow_private || !ip_is_blocked(addr.ip()))
            .collect();

        if public.is_empty() {
            return Err(std::io::Error::other(format!(
                "'{host}' resolved only to non-public addresses; refusing to connect"
            )));
        }

        Ok(public)
    }

    #[derive(Clone, Copy, Default)]
    pub struct PublicOnlyResolver {
        pub allow_private: bool,
    }

    impl reqwest::dns::Resolve for PublicOnlyResolver {
        fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
            let host = name.as_str().to_string();
            let allow_private = self.allow_private;
            Box::pin(async move {
                let addrs =
                    tokio::task::spawn_blocking(move || resolve_public(&host, allow_private))
                        .await
                        .map_err(|e| std::io::Error::other(e.to_string()))?
                        .map_err(|e| Box::new(e) as BoxErr)?;

                Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
            })
        }
    }
}

/// Errors unless `url` (http, https, ws or wss) points at a public host, for
/// connections that are not made through reqwest, such as WebSockets. IP
/// literals are checked directly and names are resolved. Does nothing when
/// `ATOMIC_ALLOW_PRIVATE_FETCH` is set. A name can still change its answer
/// between this check and the connection that follows.
#[cfg(not(target_arch = "wasm32"))]
pub async fn ensure_public_url(url: &str) -> AtomicResult<()> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Not a valid URL ({url}): {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "ws" | "wss") {
        return Err(format!("Unsupported scheme in {url}").into());
    }
    if ssrf_guard::allow_private_fetch() {
        return Ok(());
    }
    let refuse = || format!("Refusing {url}: the address is not a public one");
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) if ip_is_blocked(std::net::IpAddr::V4(v4)) => {
            Err(refuse().into())
        }
        Some(url::Host::Ipv6(v6)) if ip_is_blocked(std::net::IpAddr::V6(v6)) => {
            Err(refuse().into())
        }
        Some(url::Host::Domain(name)) => {
            let name = name.to_string();
            tokio::task::spawn_blocking(move || ssrf_guard::resolve_public(&name, false))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|_| refuse())?;
            Ok(())
        }
        Some(_) => Ok(()),
        None => Err(refuse().into()),
    }
}

/// The system's CA certificates as DER, read once from the places Android keeps
/// them: the conscrypt APEX (Android 14+) and the older system directory. The
/// usual loaders (`rustls-native-certs`, `openssl-probe`) look in neither on a
/// current phone and find no roots at all. Each file is one PEM certificate.
#[cfg(target_os = "android")]
pub(crate) fn android_root_ders() -> &'static [Vec<u8>] {
    use base64::Engine;
    static ROOTS: std::sync::OnceLock<Vec<Vec<u8>>> = std::sync::OnceLock::new();
    ROOTS.get_or_init(|| {
        let mut ders = Vec::new();
        for dir in [
            "/apex/com.android.conscrypt/cacerts",
            "/system/etc/security/cacerts",
        ] {
            let Ok(entries) = std::fs::read_dir(dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let Ok(text) = std::fs::read_to_string(entry.path()) else {
                    continue;
                };
                let Some(start) = text.find("-----BEGIN CERTIFICATE-----") else {
                    continue;
                };
                let body = &text[start + "-----BEGIN CERTIFICATE-----".len()..];
                let Some(end) = body.find("-----END CERTIFICATE-----") else {
                    continue;
                };
                let b64: String = body[..end].split_whitespace().collect();
                if let Ok(der) = base64::engine::general_purpose::STANDARD.decode(b64) {
                    ders.push(der);
                }
            }
            if !ders.is_empty() {
                break;
            }
        }
        ders
    })
}

#[cfg(target_os = "android")]
fn android_roots() -> &'static [reqwest::Certificate] {
    static ROOTS: std::sync::OnceLock<Vec<reqwest::Certificate>> = std::sync::OnceLock::new();
    ROOTS.get_or_init(|| {
        android_root_ders()
            .iter()
            .filter_map(|der| reqwest::Certificate::from_der(der).ok())
            .collect()
    })
}

#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::disallowed_methods)] // the one place the plain client is built; callers choose guarded or trusted use
pub(crate) fn http_client_builder() -> reqwest::ClientBuilder {
    super::install_default_crypto_provider();
    let builder = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10));
    #[cfg(target_os = "android")]
    let builder = builder.tls_certs_only(android_roots().iter().cloned());
    builder
}

#[cfg(target_arch = "wasm32")]
#[allow(clippy::disallowed_methods)] // wasm: the browser enforces its own network policy
pub(crate) fn http_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
}

/// Where a guarded fetch may be redirected to. Every hop must be public.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Clone, Copy, PartialEq)]
enum Redirects {
    AnyPublicHost,
    /// For a document that is stored under the URL that was asked: another
    /// host may not answer for it.
    SameHost,
}

/// Same origin, or the usual upgrade from http to https on the default ports.
#[cfg(not(target_arch = "wasm32"))]
fn stays_on_host(from: &url::Url, to: &url::Url) -> bool {
    from.origin() == to.origin()
        || (from.scheme() == "http"
            && to.scheme() == "https"
            && from.port().is_none()
            && to.port().is_none()
            && from.host() == to.host())
}

/// Same as `http_client_builder`, but with the SSRF guard wired in — for
/// fetching URLs that came from an unauthenticated, external caller (see
/// `fetch_body_untrusted`).
#[cfg(not(target_arch = "wasm32"))]
#[allow(clippy::disallowed_methods)] // this is the guarded builder: it adds the destination-address check
fn untrusted_http_client_builder(redirects: Redirects) -> reqwest::ClientBuilder {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("too many redirects");
        }
        if redirects == Redirects::SameHost
            && !attempt
                .previous()
                .last()
                .is_some_and(|from| stays_on_host(from, attempt.url()))
        {
            return attempt.error("the redirect leaves the requested host");
        }
        match ssrf_guard::check_url(attempt.url()) {
            Ok(()) => attempt.follow(),
            Err(e) => attempt.error(e),
        }
    });

    http_client_builder()
        .redirect(redirect_policy)
        .dns_resolver(std::sync::Arc::new(ssrf_guard::PublicOnlyResolver {
            allow_private: ssrf_guard::allow_private_fetch(),
        }))
}

/// A device supplies its push URL. Private network access is granted only to
/// the exact origin configured by the operator. Never forward a push on redirect.
#[cfg(not(target_arch = "wasm32"))]
pub fn notification_post(
    endpoint: &str,
    private_origin: Option<&url::Url>,
) -> AtomicResult<reqwest::RequestBuilder> {
    let url = url::Url::parse(endpoint).map_err(|_| "Invalid push endpoint")?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("Invalid push endpoint".into());
    }
    let allow_private = private_origin.is_some_and(|o| {
        o.origin() == url.origin()
            && o.path() == "/"
            && o.query().is_none()
            && o.fragment().is_none()
            && o.username().is_empty()
            && o.password().is_none()
    });
    ssrf_guard::preflight(&url, allow_private).map_err(|_| "Push endpoint is not allowed")?;
    #[allow(clippy::disallowed_methods)] // endpoint was checked by ssrf_guard::preflight just above
    let client = http_client_builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(10))
        .dns_resolver(std::sync::Arc::new(ssrf_guard::PublicOnlyResolver {
            allow_private,
        }))
        .build()
        .map_err(|_| "Could not initialize push delivery")?;
    Ok(client.post(url))
}

fn is_authentication_origin(target: &str, server: &str) -> bool {
    let (Ok(target), Ok(server)) = (url::Url::parse(target), url::Url::parse(server)) else {
        return false;
    };
    matches!(target.scheme(), "http" | "https") && target.origin() == server.origin()
}

/// Fetches a resource, makes sure its subject matches.
/// Checks the datatypes for the Values.
/// Ignores all atoms where the subject is different.
/// WARNING: Calls store methods, and is called by store methods, might get stuck in a loop!
#[tracing::instrument(skip_all)]
pub async fn fetch_resource(
    subject: &str,
    store: &impl Storelike,
    client_agent: Option<&Agent>,
) -> AtomicResult<ResourceResponse> {
    fetch_resource_opts(subject, store, client_agent, false).await
}

/// Like [`fetch_resource`], for a subject that may have come from a caller:
/// the request goes through the address guard (public addresses only, checked
/// again on every redirect hop; `ATOMIC_ALLOW_PRIVATE_FETCH` lifts it) and the
/// body is size-capped. DID subjects are routed to our own server and are not
/// guarded.
#[tracing::instrument(skip_all)]
pub async fn fetch_resource_guarded(
    subject: &str,
    store: &impl Storelike,
    client_agent: Option<&Agent>,
) -> AtomicResult<ResourceResponse> {
    fetch_resource_opts(subject, store, client_agent, true).await
}

async fn fetch_resource_opts(
    subject: &str,
    store: &impl Storelike,
    client_agent: Option<&Agent>,
    guarded: bool,
) -> AtomicResult<ResourceResponse> {
    let subject_obj = Subject::from_raw(subject, store.get_base_domain().as_deref());
    let url = if subject_obj.is_did() {
        // Route DID requests through the server's normal resource endpoint.
        // The server's catch-all GET handler parses the DID from the path
        // and resolves it locally or via DHT.
        let server = store.get_server_url();
        format!("{}/{}", server.trim_end_matches('/'), subject)
    } else {
        subject.to_string()
    };

    // DID agents are not understood by old/external servers (they can't resolve
    // `did:ad:agent:` to fetch the public key). Only sign requests to our own server.
    let effective_agent = match client_agent {
        Some(agent) if agent.subject.is_did() => {
            let server = store.get_server_url();
            if is_authentication_origin(&url, &server) {
                client_agent
            } else {
                None
            }
        }
        _ => client_agent,
    };

    let body = if guarded && !subject_obj.is_did() {
        fetch_body_guarded(&url, crate::parse::JSON_AD_MIME, effective_agent).await?
    } else {
        fetch_body(&url, crate::parse::JSON_AD_MIME, effective_agent).await?
    };
    // Parsing must not save: the body comes from another host, and parsing
    // with the default options writes every resource in it to the store as
    // Sudo, whatever its `@id`. `store_fetched_response` decides what is kept.
    let parse_opts = ParseOpts {
        save: crate::parse::SaveOpts::DontSave,
        ..ParseOpts::default()
    };
    let resources = Box::pin(parse_json_ad_string(&body, store, &parse_opts))
        .await
        .map_err(|e| format!("Error parsing body of {}. {}", subject, e))?;

    if resources.len() == 1 && is_requested_resource(&subject_obj, subject, &resources[0]) {
        Ok(ResourceResponse::Resource(resources[0].clone()))
    } else {
        let mut main_resource: Option<Resource> = None;
        let mut referenced: Vec<Resource> = Vec::new();

        for r in resources {
            if main_resource.is_none() && is_requested_resource(&subject_obj, subject, &r) {
                main_resource = Some(r);
            } else {
                referenced.push(r);
            }
        }

        let Some(main_resource) = main_resource else {
            return Err(format!(
                "Requested subject not found in returned resources: {}",
                subject
            )
            .into());
        };

        Ok(ResourceResponse::ResourceWithReferenced(
            main_resource,
            referenced,
        ))
    }
}

/// Whether `resource`, one of several in a response, is the one asked for.
/// A DID is matched without its query (drive hints); any other URL must match
/// as asked, query included: the main resource of an endpoint such as
/// `/search?q=...` carries its query, and its `include`d results do not.
fn is_requested_resource(requested: &Subject, raw: &str, resource: &Resource) -> bool {
    let found = resource.get_subject_enum();
    if requested.is_did() {
        return found.pure_id() == requested.pure_id();
    }
    found.as_str() == raw || found.as_str() == requested.as_str()
}

/// Returns the various x-atomic authentication headers, includign agent signature
pub fn get_authentication_headers(url: &str, agent: &Agent) -> AtomicResult<Vec<(String, String)>> {
    let mut headers = Vec::new();
    let now = crate::utils::now().to_string();
    let message = format!("{} {}", url, now);
    let signature = sign_message(
        &message,
        agent
            .private_key
            .as_ref()
            .ok_or("No private key in agent")?,
        &agent.public_key,
    )?;
    headers.push(("x-atomic-public-key".into(), agent.public_key.to_string()));
    headers.push(("x-atomic-signature".into(), signature));
    headers.push(("x-atomic-timestamp".into(), now));
    headers.push(("x-atomic-agent".into(), agent.subject.to_string()));
    Ok(headers)
}

/// Version 2 authentication headers: the signature also covers `method` and
/// the SHA-256 of `body`, and `x-atomic-signature-version: 2` says so. See
/// [crate::authentication::request_signature_message_v2]. `url` must be the
/// full URL the request goes to, query included, as the server sees it.
pub fn get_authentication_headers_v2(
    method: &str,
    url: &str,
    body: &[u8],
    agent: &Agent,
) -> AtomicResult<Vec<(String, String)>> {
    use crate::authentication::{
        request_signature_message_v2, sha256_hex, SIGNATURE_VERSION_2, SIGNATURE_VERSION_HEADER,
    };
    let now = crate::utils::now();
    let message = request_signature_message_v2(method, url, now, &sha256_hex(body));
    let signature = sign_message(
        &message,
        agent
            .private_key
            .as_ref()
            .ok_or("No private key in agent")?,
        &agent.public_key,
    )?;
    Ok(vec![
        ("x-atomic-public-key".into(), agent.public_key.to_string()),
        ("x-atomic-signature".into(), signature),
        ("x-atomic-timestamp".into(), now.to_string()),
        ("x-atomic-agent".into(), agent.subject.to_string()),
        (SIGNATURE_VERSION_HEADER.into(), SIGNATURE_VERSION_2.into()),
    ])
}

/// Fetches a URL, returns its body.
/// Uses the store's Agent agent (if set) to sign the request.
/// For a URL the system itself determined (a resource's own subject, a
/// federation peer, its own server) — NOT for a caller-supplied URL. See
/// `fetch_body_untrusted` for that.
#[tracing::instrument(skip_all)]
pub async fn fetch_body(
    url: &str,
    content_type: &str,
    client_agent: Option<&Agent>,
) -> AtomicResult<String> {
    if !url.starts_with("http") {
        return Err(format!("Could not fetch url '{}', must start with http.", url).into());
    }

    #[allow(clippy::disallowed_methods)]
    // for system-determined or trusted URLs; untrusted input uses fetch_body_guarded
    let client = http_client_builder()
        .build()
        .map_err(|e| format!("Could not build HTTP client: {}", e))?;

    fetch_body_with_client(&client, url, content_type, client_agent, None).await
}

/// Test helper: lets the current thread fetch from loopback servers, for tests
/// that stand up a local HTTP server (current-thread runtimes only).
#[cfg(all(test, not(target_arch = "wasm32")))]
pub(crate) fn allow_private_fetch_on_this_thread() {
    ssrf_guard::TEST_ALLOW_PRIVATE.with(|c| c.set(true));
}

/// [`fetch_body`] through the address guard and with a size cap. Redirects may
/// not leave the requested host: the caller stores the body under that URL.
async fn fetch_body_guarded(
    url: &str,
    content_type: &str,
    client_agent: Option<&Agent>,
) -> AtomicResult<String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let client = untrusted_client_for(url, Redirects::SameHost)?;
        fetch_body_with_client(
            &client,
            url,
            content_type,
            client_agent,
            Some(UNTRUSTED_BODY_MAX_BYTES),
        )
        .await
    }

    #[cfg(target_arch = "wasm32")]
    {
        if browser_local_network::would_prompt(url) {
            return Err(format!(
                "Not fetched: {url} is on the local network; the app asks before it reaches there"
            )
            .into());
        }
        fetch_body(url, content_type, client_agent).await
    }
}

/// True for a host the browser counts as local (Chrome's local network
/// access): loopback, private and link-local IPv4, `0.0.0.0`, IPv6 loopback,
/// unspecified, unique-local `fc00::/7` and link-local `fe80::/10`,
/// `localhost` and `.local`. `host` as `URL.hostname` gives it (IPv6 in
/// brackets). Keep in step with `isLocalNetworkHost` in
/// `browser/lib/src/local-network.ts`.
#[cfg(any(target_arch = "wasm32", test))]
fn is_local_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(v4) = bare.parse::<std::net::Ipv4Addr>() {
        return v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified();
    }
    if let Ok(v6) = bare.parse::<std::net::Ipv6Addr>() {
        let first = v6.segments()[0];
        return v6.is_loopback()
            || v6.is_unspecified()
            || first & 0xfe00 == 0xfc00
            || first & 0xffc0 == 0xfe80;
    }
    host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local")
}

#[cfg(test)]
mod is_local_host_tests {
    use super::is_local_host;

    #[test]
    fn counts_the_hosts_chrome_counts_as_local() {
        for host in [
            "localhost",
            "foo.localhost",
            "mac.local",
            "127.0.0.1",
            "127.5.5.5",
            "10.0.0.5",
            "172.16.0.1",
            "172.31.255.1",
            "192.168.1.20",
            "169.254.1.1",
            "0.0.0.0",
            "[::1]",
            "[::]",
            "[fc00::1]",
            "[fd12:3456::1]",
            "[fe80::1]",
            "[febf::1]",
        ] {
            assert!(is_local_host(host), "{host} is local");
        }
        for host in [
            "example.com",
            "localhost.example.com",
            "172.32.0.1",
            "172.15.0.1",
            "11.0.0.1",
            "0.0.0.1",
            "192.169.0.1",
            "[2001:db8::1]",
            "[fec0::1]",
            "[fc::1]",
        ] {
            assert!(!is_local_host(host), "{host} is not local");
        }
    }
}

/// In the browser, a request from a public page to a loopback, private or
/// `.local` address makes Chrome ask "wants to access other apps and services
/// on this device". The local database must never cause that on its own: a
/// subject it does not hold (vocabulary of a drive made on a dev machine,
/// `http://localhost:9883/…`) is left to the JavaScript store, which explains
/// first and only fetches after the person agrees (`local-network.ts` in
/// `@tomic/lib`), then stores the result here.
#[cfg(target_arch = "wasm32")]
mod browser_local_network {
    use super::is_local_host;

    fn page_hostname() -> Option<String> {
        let location = js_sys::Reflect::get(&js_sys::global(), &"location".into()).ok()?;
        js_sys::Reflect::get(&location, &"hostname".into())
            .ok()?
            .as_string()
    }

    pub fn would_prompt(url: &str) -> bool {
        let Some(target) = url::Url::parse(url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
        else {
            return false;
        };
        // A page served from this machine or the home network is never asked.
        is_local_host(&target) && page_hostname().is_some_and(|page| !is_local_host(&page))
    }
}

/// Bytes from a URL the system itself determined (a server it is connected
/// to), with the content type the server gave.
#[derive(Debug, Clone)]
pub struct FetchedBytes {
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
}

/// Fetches raw bytes from a URL the system determined, signing the request
/// with the agent when the URL is on the agent's own server (like
/// [`fetch_body`]). The body is read as a stream and refused as soon as it
/// passes `max_bytes`. Errors name the HTTP status (`Status: 403`) so a caller
/// can log why a file did not come.
#[tracing::instrument(skip_all)]
pub async fn fetch_bytes(
    url: &str,
    max_bytes: usize,
    client_agent: Option<&Agent>,
) -> AtomicResult<FetchedBytes> {
    if !url.starts_with("http") {
        return Err(format!("Could not fetch url '{}', must start with http.", url).into());
    }
    #[allow(clippy::disallowed_methods)]
    // for system-determined or trusted URLs; untrusted input uses fetch_body_guarded
    let client = http_client_builder()
        .build()
        .map_err(|e| format!("Could not build HTTP client: {}", e))?;
    let mut req = client.get(url);
    if let Some(agent) = client_agent {
        if should_sign_request(url, agent) {
            for (key, value) in get_authentication_headers(url, agent)? {
                req = req.header(key, value);
            }
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Error when fetching {}: {}", url, e))?;
    let status = resp.status().as_u16();
    if status != 200 {
        let message = format!("Could not fetch url '{}'. Status: {}", url, status);
        return Err(if status == 404 || status == 410 {
            AtomicError {
                message,
                error_type: AtomicErrorType::NotFoundError,
                subject: Some(url.to_string()),
                code: 0,
            }
        } else if status == 401 || status == 403 {
            AtomicError {
                message,
                error_type: AtomicErrorType::UnauthorizedError,
                subject: Some(url.to_string()),
                code: 0,
            }
        } else {
            message.into()
        });
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or(v).trim().to_ascii_lowercase());
    let bytes = read_body_bounded(resp, url, max_bytes).await?;
    crate::metrics::external_fetch();
    Ok(FetchedBytes {
        bytes,
        content_type,
    })
}

/// Largest body `fetch_body_untrusted` will read: a caller-supplied URL
/// must not be able to make the server buffer an arbitrarily large response.
pub const UNTRUSTED_BODY_MAX_BYTES: usize = 10 * 1024 * 1024;

/// The bytes of a file on the server at `origin`, by their BLAKE3 hash. An
/// error when they do not hash to it. Through the address guard: which server
/// hosts a drive is what others say about it.
#[cfg(feature = "ws")]
pub async fn fetch_file(origin: &str, hash: &blake3::Hash) -> AtomicResult<Vec<u8>> {
    /// Silence, not duration: a large file on a slow line takes long.
    const SILENCE: std::time::Duration = std::time::Duration::from_secs(30);
    const MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;

    let url = format!(
        "{}/download/files/{}",
        origin.trim_end_matches('/'),
        hash.to_hex()
    );
    let parsed = url::Url::parse(&url).map_err(|e| format!("Not a server ({origin}): {e}"))?;
    ssrf_guard::check_url(&parsed)?;
    let client = untrusted_http_client_builder(Redirects::SameHost)
        .timeout(std::time::Duration::from_secs(60 * 60))
        .connect_timeout(SILENCE)
        .read_timeout(SILENCE)
        .build()
        .map_err(|e| format!("Could not build HTTP client: {e}"))?;
    let mut response = client
        .get(parsed)
        .send()
        .await
        .map_err(|e| format!("Error when fetching {url}: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Could not fetch {url}: status {}", response.status()).into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Error when fetching {url}: {e}"))?
    {
        if bytes.len() as u64 + chunk.len() as u64 > MAX_BYTES {
            return Err(format!("{url} is larger than a file can be").into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if blake3::hash(&bytes) != *hash {
        return Err(format!("{url} answered with other bytes").into());
    }
    Ok(bytes)
}

/// Fetches a URL that was supplied by an unauthenticated, external caller
/// (currently: the `/import` endpoint's `url` parameter).
/// Guards against SSRF — see the `ssrf_guard` module docs above — and refuses
/// bodies over [`UNTRUSTED_BODY_MAX_BYTES`].
#[tracing::instrument(skip_all)]
pub async fn fetch_body_untrusted(url: &str, content_type: &str) -> AtomicResult<String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let client = untrusted_client_for(url, Redirects::AnyPublicHost)?;
        fetch_body_with_client(
            &client,
            url,
            content_type,
            None,
            Some(UNTRUSTED_BODY_MAX_BYTES),
        )
        .await
    }

    #[cfg(target_arch = "wasm32")]
    {
        // Runs under the browser's own fetch sandboxing; no separate guard available.
        fetch_body(url, content_type, None).await
    }
}

/// Downloads raw bytes from a URL that was supplied by a caller (a plugin's
/// `downloadURL`, say). Same SSRF guard as `fetch_body_untrusted`; the body is
/// read as a stream and the fetch fails as soon as it passes `max_bytes`, so a
/// hostile or mis-set `Content-Length` cannot get around the cap either.
#[tracing::instrument(skip_all)]
pub async fn fetch_bytes_untrusted(url: &str, max_bytes: usize) -> AtomicResult<Vec<u8>> {
    #[cfg(not(target_arch = "wasm32"))]
    let client = untrusted_client_for(url, Redirects::AnyPublicHost)?;
    #[cfg(target_arch = "wasm32")]
    #[allow(clippy::disallowed_methods)] // wasm: the browser enforces its own network policy
    let client = http_client_builder()
        .build()
        .map_err(|e| format!("Could not build HTTP client: {}", e))?;

    let resp = client.get(url).send().await.map_err(|e| {
        crate::errors::AtomicError::upstream_unreachable(format!(
            "Error when fetching {}: {}",
            url, e
        ))
    })?;
    let status = resp.status().as_u16();
    if status != 200 {
        return Err(format!("Could not fetch url '{}'. Status: {}", url, status).into());
    }
    let body = read_body_bounded(resp, url, max_bytes).await?;
    crate::metrics::external_fetch();
    Ok(body)
}

/// A bounded HTML document, including its validated final URL. Used for app
/// imports after a person confirms the destination in the host UI.
#[cfg(not(target_arch = "wasm32"))]
#[tracing::instrument(skip_all)]
pub async fn fetch_public_html(url: &str) -> AtomicResult<(String, String)> {
    const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;

    let url = url::Url::parse(url).map_err(|_| "Invalid document URL")?;
    check_public_html_url(&url)?;
    #[allow(clippy::disallowed_methods)]
    // Guarded builder: no proxy, public-only DNS and validated redirect destinations.
    let client = http_client_builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(20))
        .dns_resolver(std::sync::Arc::new(ssrf_guard::PublicOnlyResolver {
            allow_private: false,
        }))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 4 {
                return attempt.error("too many redirects");
            }
            match check_public_html_url(attempt.url()) {
                Ok(()) => attempt.follow(),
                Err(error) => attempt.error(error.to_string()),
            }
        }))
        .build()
        .map_err(|_| "Could not initialize document import")?;
    let response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "text/html, application/xhtml+xml")
        .send()
        .await
        .map_err(|_| "Could not fetch a public document at this URL")?;
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim();
    if !response.status().is_success()
        || !(content_type.eq_ignore_ascii_case("text/html")
            || content_type.eq_ignore_ascii_case("application/xhtml+xml"))
    {
        return Err("The URL did not return an HTML document".into());
    }
    let final_url = response.url().to_string();
    let bytes = read_body_bounded(response, "the public document", MAX_HTML_BYTES).await?;
    crate::metrics::external_fetch();
    Ok((String::from_utf8_lossy(&bytes).into_owned(), final_url))
}

#[cfg(not(target_arch = "wasm32"))]
fn check_public_html_url(url: &url::Url) -> AtomicResult<()> {
    if url.host().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected a public HTTP(S) URL without credentials or a custom port".into());
    }
    ssrf_guard::preflight(url, false).map_err(|_| "Expected a public HTTP(S) URL".into())
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn public_html_fetch_rejects_nonpublic_and_credentialed_urls() {
    for url in [
        "file:///tmp/document",
        "https://example.com:8080/",
        "https://secret@example.com/",
        "http://127.0.0.1/",
        "http://169.254.169.254/",
        "http://[::ffff:127.0.0.1]/",
    ] {
        assert!(check_public_html_url(&url::Url::parse(url).unwrap()).is_err());
    }
    assert!(check_public_html_url(&url::Url::parse("https://example.com/").unwrap()).is_ok());
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[tokio::test]
async fn public_html_fetch_rejects_loopback_dns() {
    assert!(fetch_public_html("http://localhost/").await.is_err());
}

/// A file fetched for someone else: see [`fetch_public_file`].
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug)]
pub struct PublicFile {
    pub bytes: Vec<u8>,
    /// The response's `Content-Type`, without parameters. Empty when absent.
    pub content_type: String,
    /// Where the bytes came from, after redirects.
    pub url: url::Url,
}

/// Downloads a file from a public HTTPS URL that a caller supplied, into
/// memory, refusing more than `max_bytes`.
///
/// HTTPS only, the default port, no credentials in the URL. Every address the
/// host resolves to must be public (no loopback, private, link-local or
/// metadata address), and the same holds for each of at most four redirects.
/// A redirect stays on the URL's own host or goes to one of `hosts`.
/// No proxy, so nothing resolves the name a second time. `ATOMIC_ALLOW_PRIVATE_FETCH`
/// does not lift this guard. The whole transfer has 45 seconds, less than a
/// view waits for its host.
#[cfg(not(target_arch = "wasm32"))]
#[tracing::instrument(skip_all)]
pub async fn fetch_public_file(
    url: &str,
    max_bytes: usize,
    hosts: &[String],
) -> AtomicResult<PublicFile> {
    let url = url::Url::parse(url).map_err(|_| "Invalid file URL")?;
    check_public_file_url(&url)?;
    let allowed: Vec<String> = url
        .host_str()
        .map(str::to_string)
        .into_iter()
        .chain(hosts.iter().cloned())
        .collect();
    #[allow(clippy::disallowed_methods)]
    // Guarded builder: no proxy, public-only DNS and validated redirect destinations.
    let client = http_client_builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(45))
        .dns_resolver(std::sync::Arc::new(ssrf_guard::PublicOnlyResolver {
            allow_private: false,
        }))
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() >= 4 {
                return attempt.error("too many redirects");
            }
            if let Err(error) = check_public_file_url(attempt.url()) {
                return attempt.error(error.to_string());
            }
            match check_file_redirect(attempt.url(), &allowed) {
                Ok(()) => attempt.follow(),
                Err(refused) => attempt.error(refused),
            }
        }))
        .build()
        .map_err(|_| "Could not initialize the file import")?;
    let response = client.get(url).send().await.map_err(|error| {
        std::error::Error::source(&error)
            .and_then(|source| source.downcast_ref::<OtherHost>())
            .map_or_else(
                || "Could not fetch a file at this URL".to_string(),
                ToString::to_string,
            )
    })?;
    if !response.status().is_success() {
        return Err(format!(
            "The URL did not return a file (HTTP {})",
            response.status().as_u16()
        )
        .into());
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let final_url = response.url().clone();
    let bytes = read_body_bounded(response, "the file", max_bytes).await?;
    crate::metrics::external_fetch();
    Ok(PublicFile {
        bytes,
        content_type,
        url: final_url,
    })
}

/// A redirect to a host that was not allowed for this download.
#[cfg(not(target_arch = "wasm32"))]
#[derive(Debug, PartialEq)]
struct OtherHost(String);

#[cfg(not(target_arch = "wasm32"))]
impl std::fmt::Display for OtherHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let host = &self.0;
        write!(
            f,
            "This URL redirects to {host}, which was not allowed. Import the file from its address on {host} instead"
        )
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl std::error::Error for OtherHost {}

/// The person is asked before an app contacts another server, so a redirect
/// goes only to a host that was allowed.
#[cfg(not(target_arch = "wasm32"))]
fn check_file_redirect(to: &url::Url, allowed: &[String]) -> Result<(), OtherHost> {
    let host = to.host_str().unwrap_or_default();
    if allowed.iter().any(|h| h == host) {
        Ok(())
    } else {
        Err(OtherHost(host.to_string()))
    }
}

/// The URL rule of [`fetch_public_file`], for the first request and for each
/// redirect. A domain name's addresses are checked when it is resolved.
#[cfg(not(target_arch = "wasm32"))]
pub fn check_public_file_url(url: &url::Url) -> AtomicResult<()> {
    if url.scheme() != "https"
        || url.host().is_none()
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected a public HTTPS URL without credentials or a custom port".into());
    }
    ssrf_guard::preflight(url, false).map_err(|_| "Expected a public HTTPS URL".into())
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn public_file_fetch_rejects_nonpublic_insecure_and_credentialed_urls() {
    for url in [
        "file:///etc/passwd",
        "ftp://example.com/file",
        "http://example.com/file.png",
        "https://example.com:8443/file.png",
        "https://user:secret@example.com/file.png",
        "https://127.0.0.1/",
        "https://10.0.0.8/",
        "https://192.168.1.1/",
        "https://169.254.169.254/latest/meta-data/",
        "https://100.64.0.1/",
        "https://0.0.0.0/",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://[fd00::1]/",
        "https://[fe80::1]/",
    ] {
        assert!(
            check_public_file_url(&url::Url::parse(url).unwrap()).is_err(),
            "{url} should be refused"
        );
    }
    for url in [
        "https://example.com/file.png",
        "https://files.example.com/a/b?signature=abc",
        "https://93.184.216.34/file",
    ] {
        assert!(
            check_public_file_url(&url::Url::parse(url).unwrap()).is_ok(),
            "{url} should be allowed"
        );
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[tokio::test]
async fn public_file_fetch_rejects_names_that_resolve_to_this_machine() {
    // The name passes the URL check; the resolver refuses its addresses.
    assert!(check_public_file_url(&url::Url::parse("https://localhost/").unwrap()).is_ok());
    assert!(fetch_public_file("https://localhost/x.png", 1024, &[])
        .await
        .is_err());
    assert!(fetch_public_file("http://example.com/x.png", 1024, &[])
        .await
        .is_err());
}

#[cfg(all(test, not(target_arch = "wasm32")))]
#[test]
fn a_file_redirect_goes_only_to_an_allowed_host() {
    let allowed = ["files.example.com".to_string(), "cdn.example.net".into()];
    let check = |to: &str| check_file_redirect(&url::Url::parse(to).unwrap(), &allowed);

    assert_eq!(check("https://files.example.com/b/2.png"), Ok(()));
    assert_eq!(check("https://CDN.example.net/2.png"), Ok(()));
    // Neither a parent domain nor a subdomain is the same host.
    for host in ["example.com", "a.files.example.com", "other.example"] {
        let refused = check(&format!("https://{host}/2.png")).unwrap_err();
        assert!(refused
            .to_string()
            .starts_with(&format!("This URL redirects to {host}, ")));
    }
}

/// Runs the pre-flight part of the SSRF guard on `url` and returns a client
/// whose resolver and redirect policy enforce the rest.
#[cfg(not(target_arch = "wasm32"))]
fn untrusted_client_for(url: &str, redirects: Redirects) -> AtomicResult<reqwest::Client> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL '{url}': {e}"))?;
    if let Err(e) = ssrf_guard::check_url(&parsed) {
        return Err(e.into());
    }

    untrusted_http_client_builder(redirects)
        .build()
        .map_err(|e| format!("Could not build HTTP client: {}", e).into())
}

/// Reads a response body into memory, refusing anything over `max_bytes`:
/// first by the declared `Content-Length`, then — since that header can be
/// absent or wrong — by counting the bytes as they stream in.
async fn read_body_bounded(
    resp: reqwest::Response,
    url: &str,
    max_bytes: usize,
) -> AtomicResult<Vec<u8>> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format!(
                "Response from '{}' is too large: {} bytes declared, limit is {} bytes",
                url, len, max_bytes
            )
            .into());
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut resp = resp;
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Error reading response body of {}: {}", url, e))?
        {
            if body.len() + chunk.len() > max_bytes {
                return Err(format!(
                    "Response from '{}' is too large: exceeds the limit of {} bytes",
                    url, max_bytes
                )
                .into());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(body)
    }

    #[cfg(target_arch = "wasm32")]
    {
        // The browser's fetch buffers for us; there is no `chunk()` here.
        let body = resp
            .bytes()
            .await
            .map_err(|e| format!("Error reading response body of {}: {}", url, e))?;
        if body.len() > max_bytes {
            return Err(format!(
                "Response from '{}' is too large: exceeds the limit of {} bytes",
                url, max_bytes
            )
            .into());
        }
        Ok(body.to_vec())
    }
}

/// `max_bytes`: cap on the body size, for URLs that came from a caller.
/// `None` reads the whole body, for URLs the system itself determined.
async fn fetch_body_with_client(
    client: &reqwest::Client,
    url: &str,
    content_type: &str,
    client_agent: Option<&Agent>,
    max_bytes: Option<usize>,
) -> AtomicResult<String> {
    let mut req = client.get(url).header("Accept", content_type);
    if let Some(agent) = client_agent {
        if should_sign_request(url, agent) {
            let headers = get_authentication_headers(url, agent)?;
            for (key, value) in headers {
                req = req.header(key, value);
            }
        } else {
            tracing::warn!(
                "Skipping signed auth headers for cross-origin fetch. url={}, agent={}",
                url,
                agent.subject
            );
        }
    }

    let resp = req.send().await.map_err(|e| {
        let message = format!("Error when fetching {}: {}", url, e);
        if e.is_redirect() {
            // The host did answer; its other subjects may load fine.
            return message.into();
        }
        crate::errors::AtomicError::upstream_unreachable(message)
    })?;
    let status = resp.status().as_u16();
    // Without reqwest's `charset` feature `text()` is exactly this lossy
    // UTF-8 decode, so the bounded path decodes the same way.
    let body = match max_bytes {
        Some(max) => {
            String::from_utf8_lossy(&read_body_bounded(resp, url, max).await?).into_owned()
        }
        None => resp
            .text()
            .await
            .map_err(|e| format!("Could not parse HTTP response for {}: {}", url, e))?,
    };
    if status != 200 {
        let message = format!("Could not fetch url '{}'. Status: {}", url, status);
        // 404 and 410 are the server's definitive answer, unlike a 5xx or a
        // network error. Callers use the type to remember it.
        return Err(if status == 404 || status == 410 {
            AtomicError {
                message,
                error_type: AtomicErrorType::NotFoundError,
                subject: Some(url.to_string()),
                code: 0,
            }
        } else if status == 401 || status == 403 {
            AtomicError {
                message,
                error_type: AtomicErrorType::UnauthorizedError,
                subject: Some(url.to_string()),
                code: 0,
            }
        } else {
            message.into()
        });
    };
    crate::metrics::external_fetch();
    Ok(body)
}

fn should_sign_request(url: &str, agent: &Agent) -> bool {
    // DID agents can be verified without fetching an HTTP subject.
    if agent.subject.is_did() {
        return true;
    }

    let Ok(target) = url::Url::parse(url) else {
        return false;
    };

    let Ok(agent_url) = url::Url::parse(agent.subject.as_str()) else {
        return false;
    };

    target.scheme() == agent_url.scheme()
        && target.host_str() == agent_url.host_str()
        && target.port_or_known_default() == agent_url.port_or_known_default()
}

/// JSON-AD body for posting a commit (HTTP or WS). Includes signature; omits `@id`.
pub async fn commit_to_wire_json(
    commit: &crate::Commit,
    store: &impl Storelike,
) -> AtomicResult<String> {
    let mut json_val: serde_json::Value =
        serde_json::from_str(&commit.into_resource(store).await?.to_json_ad(None)?)?;
    if let Some(obj) = json_val.as_object_mut() {
        obj.remove("@id");
    }
    Ok(serde_json::to_string(&json_val)?)
}

/// Posts a Commit to the endpoint of the Subject from the Commit
pub async fn post_commit(commit: &crate::Commit, store: &impl Storelike) -> AtomicResult<()> {
    let subject_str = commit.get_subject();
    let subject = Subject::from_raw(subject_str.as_str(), store.get_base_domain().as_deref());
    let server_url = if subject.is_did() {
        let mut url = store.get_server_url().to_string();
        if !url.ends_with('/') {
            url.push('/');
        }
        url
    } else {
        crate::utils::server_url(subject_str.as_str())?
    };
    // Default Commit endpoint is `https://example.com/commit`
    let endpoint = format!("{}commit", server_url);
    post_commit_custom_endpoint(&endpoint, commit, store).await
}

/// Posts a Commit to the server `origin`, whatever its subject says.
pub async fn post_commit_to(
    origin: &str,
    commit: &crate::Commit,
    store: &impl Storelike,
) -> AtomicResult<()> {
    let endpoint = format!("{}/commit", origin.trim_end_matches('/'));
    post_commit_custom_endpoint(&endpoint, commit, store).await
}

/// Accepts an invite `token` at the server `origin` as `agent`: an
/// authenticated `POST {origin}/invites?token=…`. The server checks the
/// token and adds `agent` to the target's `read` (and `write`) list. This is
/// the server form of an invite; the serverless one is redeemed at the
/// inviter's device (`sync::invite`).
#[cfg(not(target_arch = "wasm32"))]
pub async fn accept_invite_at_server(origin: &str, token: &str, agent: &Agent) -> AtomicResult<()> {
    let parsed = crate::invite_token::InviteToken::decode(token)?;
    parsed.check_expiry(crate::utils::now())?;
    let key = parsed
        .signer_public_key()
        .ok_or("This invite has no verifiable issuer.")?;
    parsed
        .verify_signature(key)
        .map_err(|_| "Invalid invitation signature")?;
    let origin = parsed.check_redemption_server(origin)?;
    let mut url = url::Url::parse(&origin).map_err(|_| "Invalid invitation server")?;
    url.set_path("/invites");
    url.query_pairs_mut().append_pair("token", token);
    #[allow(clippy::disallowed_methods)] // invitation server comes from a signed invitation token
    let mut client = http_client_builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    // HTTP is allowed only on loopback. Keep localhost names on the device
    // even if its system resolver would send the name to an external DNS server.
    if let ("http", Some(url::Host::Domain(name))) = (url.scheme(), url.host()) {
        let loopbacks = [
            std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, 0)),
            std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, 0)),
        ];
        client = client.resolve_to_addrs(name, &loopbacks);
    }
    let client = client
        .build()
        .map_err(|_| "Could not initialize invite redemption")?;
    let mut req = client
        .post(url.clone())
        .header("Accept", crate::parse::JSON_AD_MIME);
    for (k, v) in get_authentication_headers_v2("POST", url.as_str(), b"", agent)? {
        req = req.header(k, v);
    }
    let response = req.send().await.map_err(|_| {
        crate::errors::AtomicError::upstream_unreachable(format!("Could not reach {origin}"))
    })?;
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    Err(format!(
        "The issuing server refused this invitation (HTTP {}).",
        status.as_u16()
    )
    .into())
}

/// Posts a Commit to an endpoint
/// Default commit endpoint is `https://example.com/commit`
async fn post_commit_custom_endpoint(
    endpoint: &str,
    commit: &crate::Commit,
    store: &impl Storelike,
) -> AtomicResult<()> {
    let json = commit_to_wire_json(commit, store).await?;

    #[allow(clippy::disallowed_methods)]
    // the endpoint is the configured server of the resource being synced
    let client = http_client_builder()
        .build()
        .map_err(|e| format!("Could not build HTTP client: {}", e))?;

    let resp = client
        .post(endpoint)
        .header("Content-Type", "application/json")
        .body(json)
        .send()
        .await
        .map_err(|e| format!("Error when posting commit to {}: {}", endpoint, e))?;

    let status = resp.status().as_u16();
    if status != 200 {
        let body = resp.text().await.unwrap_or_default();
        Err(format!(
            "Failed applying commit to {}. Status: {} Body: {}",
            endpoint, status, body
        )
        .into())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod test {
    use super::*;

    /// A search answer with `include=true` holds the results and the endpoint
    /// resource, whose subject keeps its query. Comparing query-less ids with
    /// the asked URL found no main resource, and `atomic-cli search` failed.
    #[test]
    fn main_resource_of_an_endpoint_keeps_its_query() {
        let url = "http://localhost:9883/search?q=wifi&include=true&limit=10&parents=";
        let requested = Subject::from_raw(url, None);
        let endpoint = Resource::new(url.to_string());
        let result = Resource::new("http://localhost:9883/search".to_string());
        let other = Resource::new("https://atomicdata.dev/datatypes/integer".to_string());
        assert!(is_requested_resource(&requested, url, &endpoint));
        assert!(!is_requested_resource(&requested, url, &result));
        assert!(!is_requested_resource(&requested, url, &other));
    }

    /// A DID still matches without its drive hint.
    #[test]
    fn did_matches_without_its_query() {
        let id = "did:ad:2ZbdtAKS4Bhpcpb1wO9Q5UvmGmcYV1R2dzlRGKXJ4CGaoBpVIxqVi4f5lfQNQtFUjxk2mIRFHBXhDHGfNWOHVw";
        let asked = format!("{id}?drive=did:ad:other");
        let requested = Subject::from_raw(&asked, None);
        assert!(is_requested_resource(
            &requested,
            &asked,
            &Resource::new(id.to_string())
        ));
    }

    /// What the Rust client signs, the server-side check accepts, and only
    /// for that method and body.
    #[test]
    fn v2_headers_verify() {
        let agent = Agent::new(None).unwrap();
        let url = "https://proxy.example/connect/redeem?x=1";
        let body = br#"{"code":"c","code_verifier":"v"}"#;
        let headers = get_authentication_headers_v2("post", url, body, &agent).unwrap();
        let get = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
                .unwrap()
        };
        assert_eq!(get("x-atomic-signature-version"), "2");
        let auth = |method: &str, body: &[u8]| crate::authentication::AuthValues {
            public_key: get("x-atomic-public-key"),
            timestamp: get("x-atomic-timestamp").parse().unwrap(),
            signature: get("x-atomic-signature"),
            requested_subject: url.to_string(),
            agent_subject: get("x-atomic-agent"),
            request: Some(crate::authentication::RequestBinding::new(method, body)),
        };
        crate::authentication::check_auth_signature(url, &auth("POST", body)).unwrap();
        assert!(crate::authentication::check_auth_signature(url, &auth("POST", b"{}")).is_err());
        assert!(crate::authentication::check_auth_signature(url, &auth("PUT", body)).is_err());
    }

    #[test]
    fn authentication_origin_rejects_lookalikes() {
        let server = "https://example.com";
        assert!(is_authentication_origin(
            "https://example.com/resource",
            server
        ));
        assert!(!is_authentication_origin(
            "https://example.com.evil.test/resource",
            server
        ));
        assert!(!is_authentication_origin(
            "https://example.com@evil.test/resource",
            server
        ));
        assert!(!is_authentication_origin(
            "https://example.com:8443/resource",
            server
        ));
        assert!(!is_authentication_origin(
            "http://example.com/resource",
            server
        ));
    }

    #[test]
    fn authentication_origin_accepts_normalized_origins_and_rejects_invalid_urls() {
        assert!(is_authentication_origin(
            "https://EXAMPLE.com:443/resource",
            "https://example.com/"
        ));
        assert!(is_authentication_origin(
            "http://localhost:9883/resource",
            "http://localhost:9883"
        ));
        assert!(!is_authentication_origin(
            "/resource",
            "https://example.com"
        ));
        assert!(!is_authentication_origin(
            "https://example.com/resource",
            ""
        ));
        assert!(!is_authentication_origin(
            "file:///resource",
            "file:///server"
        ));
    }

    #[tokio::test]
    #[ignore]
    async fn fetch_resource_basic() {
        let store = crate::Store::init().await.unwrap();
        let resource = fetch_resource(crate::urls::SHORTNAME, &store, None)
            .await
            .unwrap()
            .to_single();

        let shortname = resource.get(crate::urls::SHORTNAME).unwrap();
        assert!(shortname.to_string() == "shortname");
    }

    #[tokio::test]
    #[ignore]
    async fn post_commit_basic() {
        // let store = Store::init().unwrap();
        // // TODO actually make this work
        // let commit = crate::commit::CommitBuilder::new("subject".into())
        //     .sign(&agent)
        //     .unwrap();
        // post_commit(&commit).unwrap();
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod ssrf_guard_tests {
    use super::ssrf_guard::{ip_is_blocked, preflight, resolve_public};
    use std::net::IpAddr;

    fn url(s: &str) -> url::Url {
        url::Url::parse(s).unwrap()
    }

    #[test]
    fn blocks_internal_ips() {
        for s in [
            "127.0.0.1",
            "169.254.169.254", // cloud metadata
            "10.0.0.5",
            "172.16.9.9",
            "192.168.1.1",
            "100.64.0.1", // CGNAT
            "0.0.0.0",
            "::1",
            "fc00::1",          // ULA
            "fe80::1",          // link-local
            "::ffff:127.0.0.1", // v4-mapped loopback
        ] {
            let ip: IpAddr = s.parse().unwrap();
            assert!(ip_is_blocked(ip), "{s} must be blocked");
        }
    }

    #[test]
    fn allows_public_ips() {
        for s in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "2606:4700:4700::1111",
        ] {
            let ip: IpAddr = s.parse().unwrap();
            assert!(!ip_is_blocked(ip), "{s} must be allowed");
        }
    }

    #[test]
    fn notification_post_allows_only_the_configured_private_origin() {
        use super::notification_post;
        let origin = url::Url::parse("https://127.0.0.1:7443").unwrap();
        assert!(notification_post("https://push.example/device", None).is_ok());
        assert!(notification_post("https://127.0.0.1/device", None).is_err());
        assert!(notification_post("https://127.0.0.1/device", Some(&origin)).is_err());
        assert!(notification_post("https://127.0.0.1:7443/device", Some(&origin)).is_ok());
    }

    #[test]
    fn preflight_rejects_bad_scheme_and_literal_internal() {
        assert!(preflight(&url("http://127.0.0.1/"), false).is_err());
        assert!(preflight(&url("http://169.254.169.254/latest/meta-data/"), false).is_err());
        assert!(preflight(&url("http://[::1]/"), false).is_err());
        assert!(preflight(&url("http://192.168.0.1/admin"), false).is_err());
        assert!(preflight(&url("ftp://example.com/"), false).is_err());
        assert!(url::Url::parse("not a url").is_err());
    }

    #[test]
    fn preflight_allows_public_literal_and_domains() {
        // Domains pass preflight and are screened at connect time by the resolver.
        assert!(preflight(&url("http://example.com/page"), false).is_ok());
        assert!(preflight(&url("https://1.1.1.1/"), false).is_ok());
    }

    #[test]
    fn preflight_escape_hatch_allows_internal_but_still_rejects_bad_scheme() {
        // With the escape hatch, internal literals are allowed...
        assert!(preflight(&url("http://127.0.0.1/"), true).is_ok());
        // ...but non-http(s) schemes are still refused.
        assert!(preflight(&url("ftp://example.com/"), true).is_err());
    }

    #[test]
    fn resolver_rejects_loopback_domain() {
        // `localhost` resolves only to loopback → the resolver refuses it,
        // before any socket is opened.
        assert!(resolve_public("localhost", false).is_err());
    }

    #[test]
    fn resolver_filters_but_keeps_public() {
        // A literal public IP passes the resolver unchanged.
        let addrs = resolve_public("1.1.1.1", false).unwrap();
        assert!(!addrs.is_empty());
        assert!(addrs.iter().all(|sa| !ip_is_blocked(sa.ip())));
    }

    #[test]
    fn resolver_escape_hatch_allows_loopback() {
        assert!(resolve_public("localhost", true).is_ok());
    }

    /// End-to-end wiring: fetching a loopback-resolving domain must be refused
    /// via the untrusted (import) path.
    #[tokio::test]
    async fn fetch_body_untrusted_blocks_localhost_domain() {
        let result = super::fetch_body_untrusted("http://localhost:1/", "text/html").await;
        assert!(
            result.is_err(),
            "untrusted fetch of loopback-resolving domain must fail"
        );
    }

    /// Non-http(s) schemes are rejected before any network activity.
    #[tokio::test]
    async fn fetch_body_untrusted_blocks_bad_scheme() {
        let result = super::fetch_body_untrusted("file:///etc/passwd", "text/html").await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn fetch_body_guarded_blocks_private_addresses() {
        for url in [
            "http://127.0.0.1:1/x",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.1/x",
            "http://[::1]:1/x",
        ] {
            let err = super::fetch_body_guarded(url, "application/ad+json", None)
                .await
                .unwrap_err();
            assert!(
                !err.to_string().contains("Error when fetching"),
                "{url} must be refused before any request: {err}"
            );
        }
    }

    #[tokio::test]
    async fn fetch_bytes_untrusted_blocks_localhost_and_bad_scheme() {
        assert!(super::fetch_bytes_untrusted("http://127.0.0.1:1/", 1024)
            .await
            .is_err());
        assert!(super::fetch_bytes_untrusted("file:///etc/passwd", 1024)
            .await
            .is_err());
    }
}

/// The body cap. These talk to a one-shot loopback server through the plain
/// (guard-less) client, since the guard refuses loopback and its escape hatch
/// is process-global; `read_body_bounded` is the same function either way.
#[cfg(all(test, not(target_arch = "wasm32")))]
mod bounded_body_tests {
    use std::io::{Read, Write};

    /// Serves one raw HTTP response on a loopback port, returns its URL.
    fn one_shot_server(response: Vec<u8>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            // Read the request head; we do not care what it says.
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let _ = stream.write_all(&response);
            let _ = stream.flush();
        });
        format!("http://127.0.0.1:{port}/")
    }

    async fn fetch(url: &str, max_bytes: usize) -> crate::errors::AtomicResult<Vec<u8>> {
        #[allow(clippy::disallowed_methods)] // test client for a local listener
        let client = super::http_client_builder().build().unwrap();
        let resp = client.get(url).send().await.unwrap();
        super::read_body_bounded(resp, url, max_bytes).await
    }

    #[tokio::test]
    async fn declared_content_length_over_cap_is_refused() {
        let url = one_shot_server(
            b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n".to_vec(),
        );
        let err = fetch(&url, 1024).await.unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn streamed_body_over_cap_is_refused() {
        // Chunked, so there is no Content-Length to check up front and the
        // stream counter has to catch it.
        let mut response =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
        for _ in 0..4 {
            response.extend_from_slice(b"400\r\n");
            response.extend_from_slice(&[b'x'; 0x400]);
            response.extend_from_slice(b"\r\n");
        }
        response.extend_from_slice(b"0\r\n\r\n");
        let url = one_shot_server(response);
        let err = fetch(&url, 1024).await.unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");
    }

    #[tokio::test]
    async fn body_within_cap_is_read_in_full() {
        let mut response =
            b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n".to_vec();
        response.extend_from_slice(&[b'y'; 1024]);
        let url = one_shot_server(response);
        let body = fetch(&url, 1024).await.unwrap();
        assert_eq!(body.len(), 1024);
    }
}

/// External vocabulary on GitHub Pages is served as
/// `application/octet-stream` (the files have no `.json` extension), so the
/// fetch goes by the body, not the Content-Type: a JSON-AD body is accepted
/// whatever the type says, and anything that is not JSON-AD is refused
/// however it is labelled.
#[cfg(all(test, not(target_arch = "wasm32")))]
mod content_type_tests {
    use std::io::{Read, Write};

    /// Serves `body` with `content_type` once on a loopback port. Returns
    /// the URL, which is also the subject the body should carry.
    fn serve_once(content_type: &'static str, body: impl FnOnce(&str) -> Vec<u8>) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!(
            "http://127.0.0.1:{}/ontology/classes/draft-v1",
            listener.local_addr().unwrap().port()
        );
        let body = body(&url);
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(&body);
            let _ = stream.flush();
        });
        url
    }

    fn class_doc(subject: &str) -> Vec<u8> {
        serde_json::json!({
            "@id": subject,
            crate::urls::IS_A: [crate::urls::CLASS],
            crate::urls::SHORTNAME: "draft",
            crate::urls::DESCRIPTION: "A class served the way GitHub Pages serves it.",
        })
        .to_string()
        .into_bytes()
    }

    #[tokio::test]
    async fn json_ad_served_as_octet_stream_is_accepted() {
        let store = crate::Store::init().await.unwrap();
        let url = serve_once("application/octet-stream", class_doc);

        let resource = super::fetch_resource(&url, &store, None)
            .await
            .unwrap()
            .to_single();

        assert_eq!(resource.get_subject().as_str(), url);
        assert_eq!(
            resource.get(crate::urls::SHORTNAME).unwrap().to_string(),
            "draft"
        );
    }

    /// Answers one request with a redirect to `location`. Returns its URL.
    fn redirect_once(location: String) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/doc", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0u8; 4096]);
            let _ = stream.write_all(
                format!("HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            );
        });
        url
    }

    #[tokio::test]
    async fn another_host_may_not_answer_for_the_requested_url() {
        super::allow_private_fetch_on_this_thread();
        let store = crate::Store::init().await.unwrap();
        let other = serve_once("application/ad+json", class_doc);
        let url = redirect_once(other);

        let error = super::fetch_resource_guarded(&url, &store, None)
            .await
            .err()
            .unwrap();
        assert!(error.to_string().contains("redirect"), "{error}");
        assert_ne!(
            error.error_type,
            crate::errors::AtomicErrorType::UpstreamUnreachable
        );
    }

    #[test]
    fn a_redirect_stays_on_the_host_or_upgrades_to_https() {
        let stays = |from: &str, to: &str| {
            super::stays_on_host(&from.parse().unwrap(), &to.parse().unwrap())
        };
        assert!(stays("https://a.example/x", "https://a.example/y"));
        assert!(stays("http://a.example/x", "https://a.example/x"));
        assert!(!stays("https://a.example/x", "http://a.example/x"));
        assert!(!stays("https://a.example/x", "https://b.example/x"));
        assert!(!stays("http://a.example/x", "https://a.example:8443/x"));
    }

    #[tokio::test]
    async fn html_served_as_octet_stream_is_refused() {
        let store = crate::Store::init().await.unwrap();
        let url = serve_once("application/octet-stream", |_| {
            b"<!DOCTYPE html><html><body>404: not a vocabulary</body></html>".to_vec()
        });

        assert!(super::fetch_resource(&url, &store, None).await.is_err());
    }

    #[tokio::test]
    async fn binary_served_as_octet_stream_is_refused() {
        let store = crate::Store::init().await.unwrap();
        let url = serve_once("application/octet-stream", |_| {
            vec![
                0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d,
            ]
        });

        assert!(super::fetch_resource(&url, &store, None).await.is_err());
    }

    #[tokio::test]
    #[allow(clippy::disallowed_methods)] // test against a local listener
    async fn a_host_that_does_not_answer_is_typed_as_unreachable() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let url = format!("http://127.0.0.1:{port}/drive/x");
        crate::client::install_default_crypto_provider();
        let err = super::fetch_body_with_client(
            &reqwest::Client::new(),
            &url,
            "application/ad+json",
            None,
            None,
        )
        .await
        .unwrap_err();

        assert_eq!(err.error_type, crate::AtomicErrorType::UpstreamUnreachable);
        assert!(err
            .message
            .starts_with(crate::errors::UPSTREAM_UNREACHABLE_MARKER));
    }
}
