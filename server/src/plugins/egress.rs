//! What a plugin is allowed to connect to.
//!
//! Plugins used to get [`inherit_network`], which is
//! `socket_addr_check(|_, _| true)` — the host's entire network, including
//! loopback, the private ranges, and whatever instance-metadata endpoint the
//! host happens to be able to reach. A plugin that computes a URL from data
//! nobody audited could therefore read the machine it runs on.
//!
//! The check runs on the *resolved* address, which is the only place it can
//! work: a hostname that resolves to `169.254.169.254` is the whole attack, and
//! no amount of inspecting the hostname catches it.
//!
//! [`inherit_network`]: wasmtime_wasi::p2::WasiCtxBuilder::inherit_network

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// A plugin's fetch is a background job's worth of patience, not a user's.
pub const FETCH_TIMEOUT_SECS: u64 = 30;
/// Enough for an API page, far short of letting a plugin stream a disk image
/// into the host's memory.
pub const FETCH_MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

/// Why an address was refused. The plugin sees only that it was; this is for
/// the host's log, where "which range" is the question worth answering.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    Loopback,
    Private,
    LinkLocal,
    Unspecified,
    Multicast,
    /// IPv6 unique-local (`fc00::/7`) — the v6 equivalent of a private range.
    UniqueLocal,
    /// An IPv4 address wearing an IPv6 costume; judged on what it maps to.
    MappedV4(&'static str),
    /// Not a public unicast address for a reason none of the above names: a
    /// reserved or documentation range, or an IPv6 prefix that carries an IPv4
    /// address inside it (NAT64, 6to4, Teredo, IPv4-compatible).
    NotPublic,
}

/// Whether a plugin may connect to this address.
///
/// Deliberately a denylist of ranges rather than an allowlist of hosts: the
/// hostname is not available here, so exact-origin allowlisting belongs at the
/// `http-request` boundary, where it is. This closes the range that gets a
/// server owned; that one stops a plugin talking to the wrong public API.
///
/// The decision is the library's [`atomic_lib::client::ip_is_blocked`], the
/// same check the import fetch uses, so there is one definition of "public".
/// The ranges below only name the reason for the log.
pub fn refuse_address(addr: IpAddr) -> Option<Refusal> {
    if !atomic_lib::client::ip_is_blocked(addr) {
        return None;
    }
    let named = match addr {
        IpAddr::V4(v4) => refuse_v4(v4),
        IpAddr::V6(v6) => refuse_v6(v6),
    };
    Some(named.unwrap_or(Refusal::NotPublic))
}

fn refuse_v4(addr: Ipv4Addr) -> Option<Refusal> {
    if addr.is_loopback() {
        return Some(Refusal::Loopback);
    }

    if addr.is_unspecified() {
        return Some(Refusal::Unspecified);
    }

    // 169.254.0.0/16 — cloud instance metadata lives at 169.254.169.254, which
    // is the single address most worth keeping a plugin away from.
    if addr.is_link_local() {
        return Some(Refusal::LinkLocal);
    }

    if addr.is_private() {
        return Some(Refusal::Private);
    }

    if addr.is_multicast() || addr.is_broadcast() {
        return Some(Refusal::Multicast);
    }

    // 100.64.0.0/10, carrier-grade NAT. Not `is_private()`, but just as much
    // someone else's internal network.
    if addr.octets()[0] == 100 && (64..=127).contains(&addr.octets()[1]) {
        return Some(Refusal::Private);
    }

    None
}

fn refuse_v6(addr: Ipv6Addr) -> Option<Refusal> {
    // `::ffff:169.254.169.254` reaches the same metadata endpoint as the v4
    // form, so it is judged as what it maps to rather than as a v6 address.
    if let Some(mapped) = addr.to_ipv4_mapped() {
        return refuse_v4(mapped).map(|refusal| {
            Refusal::MappedV4(match refusal {
                Refusal::Loopback => "loopback",
                Refusal::Private => "private",
                Refusal::LinkLocal => "link-local",
                Refusal::Unspecified => "unspecified",
                Refusal::Multicast => "multicast",
                _ => "blocked",
            })
        });
    }

    if addr.is_loopback() {
        return Some(Refusal::Loopback);
    }

    if addr.is_unspecified() {
        return Some(Refusal::Unspecified);
    }

    if addr.is_multicast() {
        return Some(Refusal::Multicast);
    }

    let segments = addr.segments();

    // fe80::/10
    if segments[0] & 0xffc0 == 0xfe80 {
        return Some(Refusal::LinkLocal);
    }

    // fc00::/7
    if segments[0] & 0xfe00 == 0xfc00 {
        return Some(Refusal::UniqueLocal);
    }

    None
}

/// Resolve once and return only checked destinations for the host HTTP client.
pub async fn checked_addresses(url: &url::Url) -> Result<Vec<std::net::SocketAddr>, String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("only HTTP and HTTPS are fetchable".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("credentials belong in host-owned secrets, not URLs".into());
    }
    let host = url.host_str().ok_or("URL has no host")?;
    let port = url.port_or_known_default().ok_or("URL has no port")?;
    let addresses: Vec<_> = tokio::net::lookup_host((host.trim_matches(['[', ']']), port))
        .await
        .map_err(|e| format!("could not resolve {host}: {e}"))?
        .collect();
    if addresses.is_empty() {
        return Err("host resolved to no addresses".into());
    }
    for address in &addresses {
        if let Some(refusal) = refuse_address(address.ip()) {
            return Err(format!(
                "{host} resolves to a refused address ({refusal:?})"
            ));
        }
    }
    Ok(addresses)
}

/// The `scheme://host[:port]` of a URL, which is what an origin allowlist and a
/// secret's scope are both expressed in.
pub fn origin_of(url: &url::Url) -> Result<String, String> {
    let host = url.host_str().ok_or("URL has no host")?;

    Ok(match url.port() {
        Some(port) => format!("{}://{}:{}", url.scheme(), host, port),
        None => format!("{}://{}", url.scheme(), host),
    })
}

/// Refuses a header that describes the connection rather than the request.
///
/// Which host is addressed, how the body is framed and what happens to the
/// connection are decided by the checked URL and the HTTP client. A request
/// header that says otherwise would let what the receiving side routes on, or
/// reads as the body, differ from what was checked here.
pub fn refuse_transport_headers(headers: &[(String, String)]) -> Option<String> {
    const REFUSED: [&str; 7] = [
        "host",
        "connection",
        "transfer-encoding",
        "content-length",
        "upgrade",
        "te",
        "trailer",
    ];
    headers
        .iter()
        .map(|(name, _)| name.trim().to_ascii_lowercase())
        .find(|name| REFUSED.contains(&name.as_str()) || name.starts_with("proxy-"))
        .map(|name| {
            format!("the `{name}` header is set by the server and cannot be given by a plugin")
        })
}

/// Refuses a secret handle anywhere it must not be substituted.
///
/// A credential in a URL is written to access logs, proxy logs and `Referer`
/// headers as a matter of course, so quietly sending one there would be worse
/// than refusing. The same goes for a body, which the plugin can log itself.
pub fn refuse_misplaced_handles(url: &str, body: Option<&str>) -> Option<String> {
    use atomic_lib::db::plugin_secret::mentions_handle;

    if mentions_handle(url) {
        return Some(
            "a secret handle in the URL is refused: credentials in a URL end up in logs. Put it in a header.".to_string(),
        );
    }

    if body.is_some_and(mentions_handle) {
        return Some(
            "a secret handle in the body is refused; substitution happens only in header values."
                .to_string(),
        );
    }

    None
}

/// Substitutes `secret:<name>` in header values.
///
/// `resolve` is given the secret's name and returns its value if the plugin has
/// one of that name scoped to this origin. A handle that does not resolve is an
/// error rather than a request sent without credentials — a 401 from the far
/// end is a much worse way to learn a secret is missing.
pub fn substitute_headers<F>(
    headers: Vec<(String, String)>,
    mut resolve: F,
) -> Result<Vec<(String, String)>, String>
where
    F: FnMut(&str) -> Option<String>,
{
    use atomic_lib::db::plugin_secret::{mentions_handle, SECRET_HANDLE_PREFIX};

    let mut out = Vec::with_capacity(headers.len());

    for (name, value) in headers {
        // A handle is the whole value, or follows a scheme like `Bearer `.
        let substituted = match value.rsplit_once(SECRET_HANDLE_PREFIX) {
            None => value,
            Some((prefix, secret_name)) => {
                let Some(secret) = resolve(secret_name) else {
                    return Err(format!(
                        "no secret `{secret_name}` is available to this plugin for this origin",
                    ));
                };

                format!("{prefix}{secret}")
            }
        };

        // Belt and braces: a value that still mentions a handle after
        // substitution means one was missed, and sending it would leak the
        // shape of the plugin's secrets to the far end.
        if mentions_handle(&substituted) {
            return Err(format!("header `{name}` still contains a secret handle"));
        }

        out.push((name, substituted));
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connection_level_headers_are_refused() {
        let header = |name: &str| vec![(name.to_string(), "x".to_string())];
        for name in [
            "Host",
            "connection",
            "Transfer-Encoding",
            "Content-Length",
            "Upgrade",
            "Proxy-Authorization",
            "proxy-connection",
            "TE",
            "Trailer",
            " host ",
        ] {
            let refusal = refuse_transport_headers(&header(name));
            assert!(refusal.is_some(), "{name}");
        }
        for name in [
            "Authorization",
            "Accept",
            "Content-Type",
            "X-Api-Key",
            "Hosts",
        ] {
            assert_eq!(refuse_transport_headers(&header(name)), None, "{name}");
        }
    }

    fn refused(addr: &str) -> Option<Refusal> {
        refuse_address(addr.parse().expect("test address parses"))
    }

    #[test]
    fn allows_ordinary_public_addresses() {
        // The example plugin posts to a Discord webhook; that has to keep working.
        assert_eq!(refused("1.1.1.1"), None);
        assert_eq!(refused("162.159.128.233"), None);
        assert_eq!(refused("2606:4700::6810:85e5"), None);
    }

    #[test]
    fn refuses_cloud_instance_metadata() {
        assert_eq!(refused("169.254.169.254"), Some(Refusal::LinkLocal));
        assert_eq!(
            refused("::ffff:169.254.169.254"),
            Some(Refusal::MappedV4("link-local")),
        );
    }

    #[test]
    fn refuses_the_machine_it_runs_on() {
        assert_eq!(refused("127.0.0.1"), Some(Refusal::Loopback));
        assert_eq!(refused("127.5.5.5"), Some(Refusal::Loopback));
        assert_eq!(refused("::1"), Some(Refusal::Loopback));
        assert_eq!(
            refused("::ffff:127.0.0.1"),
            Some(Refusal::MappedV4("loopback")),
        );
    }

    #[test]
    fn refuses_private_networks() {
        assert_eq!(refused("10.0.0.5"), Some(Refusal::Private));
        assert_eq!(refused("172.16.0.5"), Some(Refusal::Private));
        assert_eq!(refused("172.31.255.255"), Some(Refusal::Private));
        assert_eq!(refused("192.168.1.1"), Some(Refusal::Private));
        assert_eq!(refused("fd00::1"), Some(Refusal::UniqueLocal));
    }

    #[test]
    fn refuses_carrier_grade_nat() {
        assert_eq!(refused("100.64.0.1"), Some(Refusal::Private));
        assert_eq!(refused("100.127.255.255"), Some(Refusal::Private));
        // 100.128.0.0 is outside the range and ordinary public space.
        assert_eq!(refused("100.128.0.1"), None);
    }

    #[test]
    fn refuses_unspecified_and_multicast() {
        assert_eq!(refused("0.0.0.0"), Some(Refusal::Unspecified));
        assert_eq!(refused("::"), Some(Refusal::Unspecified));
        assert_eq!(refused("224.0.0.1"), Some(Refusal::Multicast));
        assert_eq!(refused("255.255.255.255"), Some(Refusal::Multicast));
        assert_eq!(refused("ff02::1"), Some(Refusal::Multicast));
    }

    #[test]
    fn an_origin_is_scheme_host_and_port() {
        let parse = |u: &str| origin_of(&url::Url::parse(u).unwrap()).unwrap();

        assert_eq!(
            parse("https://api.example.com/v1/x?y=1"),
            "https://api.example.com"
        );
        assert_eq!(parse("http://localhost:9883/x"), "http://localhost:9883");
        // A default port normalizes away, so a secret scoped to
        // `https://api.example.com` is still spent on `https://api.example.com:443`.
        // The handler's `normalize_origin` uses the same rule, so what is stored
        // and what is compared cannot drift.
        assert_eq!(parse("https://x.test:443/"), "https://x.test");
        assert_eq!(parse("http://x.test:80/"), "http://x.test");
    }

    #[test]
    fn a_handle_in_a_url_or_body_is_refused() {
        assert!(refuse_misplaced_handles("https://x.test/?t=secret:example", None).is_some());
        assert!(
            refuse_misplaced_handles("https://x.test/", Some("{\"t\":\"secret:example\"}"))
                .is_some()
        );
        assert!(refuse_misplaced_handles("https://x.test/", Some("{}")).is_none());
    }

    #[test]
    fn a_handle_in_a_header_is_substituted() {
        let headers = vec![
            (
                "Authorization".to_string(),
                "Bearer secret:example".to_string(),
            ),
            ("X-Key".to_string(), "secret:example".to_string()),
            ("Accept".to_string(), "application/json".to_string()),
        ];

        let out = substitute_headers(headers, |name| {
            (name == "example").then(|| "tok-abc".to_string())
        })
        .expect("substituted");

        assert_eq!(out[0].1, "Bearer tok-abc");
        assert_eq!(out[1].1, "tok-abc");
        assert_eq!(out[2].1, "application/json");
    }

    #[test]
    fn a_handle_that_does_not_resolve_fails_the_request() {
        let headers = vec![(
            "Authorization".to_string(),
            "Bearer secret:missing".to_string(),
        )];

        // Not "send it without credentials" — a 401 from the far end is a far
        // worse way to learn the secret was not there.
        let err = substitute_headers(headers, |_| None).expect_err("refused");
        assert!(err.contains("missing"));
    }

    /// Only public unicast addresses are reachable: an IPv6 prefix that
    /// carries an IPv4 address, and the reserved IPv4 ranges, are not.
    #[test]
    fn refuses_what_the_library_guard_refuses() {
        for addr in [
            "64:ff9b::a9fe:a9fe", // NAT64
            "64:ff9b::7f00:1",
            "2002:a9fe:a9fe::1", // 6to4
            "2002:7f00:1::",
            "::169.254.169.254", // IPv4-compatible
            "::7f00:1",
            "2001:0:a9fe:a9fe::1", // Teredo
            "2001:db8::1",         // documentation
            "198.18.0.1",          // benchmarking
            "198.19.255.255",
            "240.0.0.1", // reserved
            "192.0.0.1",
            "192.0.2.1",
            "0.1.2.3",
        ] {
            let ip: IpAddr = addr.parse().expect("test address parses");
            assert!(refused(addr).is_some(), "{addr} must be refused");
            assert!(atomic_lib::client::ip_is_blocked(ip), "{addr}");
        }
        assert_eq!(refused("64:ff9b::a9fe:a9fe"), Some(Refusal::NotPublic));
        assert_eq!(refused("198.18.0.1"), Some(Refusal::NotPublic));
    }

    /// The plugin guard and the library guard agree on every address.
    #[test]
    fn agrees_with_the_library_guard() {
        for addr in [
            "1.1.1.1",
            "127.0.0.1",
            "10.0.0.5",
            "100.64.0.1",
            "100.128.0.1",
            "169.254.169.254",
            "198.18.0.1",
            "240.0.0.1",
            "2606:4700::6810:85e5",
            "64:ff9b::a9fe:a9fe",
            "2002:a9fe:a9fe::1",
            "::1",
            "fd00::1",
            "fe80::1",
        ] {
            let ip: IpAddr = addr.parse().expect("test address parses");
            assert_eq!(
                refused(addr).is_some(),
                atomic_lib::client::ip_is_blocked(ip),
                "{addr}"
            );
        }
    }

    #[test]
    fn refuses_link_local_v6() {
        assert_eq!(refused("fe80::1"), Some(Refusal::LinkLocal));
    }

    #[test]
    fn does_not_refuse_addresses_that_merely_look_private() {
        // 172.32.x is outside 172.16.0.0/12, and 192.169.x outside 192.168/16.
        assert_eq!(refused("172.32.0.1"), None);
        assert_eq!(refused("192.169.1.1"), None);
        assert_eq!(refused("11.0.0.1"), None);
    }
}
