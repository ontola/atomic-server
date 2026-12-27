//! What two peers must agree on without talking: the room, the peer id, the
//! channel binding and the signalling address. Byte for byte the rules of the
//! browser (`browser/lib/src/browser-peer-sync.ts`, `webrtc-peer.ts` and
//! `browser/data-browser/src/helpers/browserPeerSync.ts`).

use crate::errors::AtomicResult;
use crate::identifiers;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use url::Url;

/// Hex characters of a peer id that all tabs of one browser share. They have
/// one database, so they count as one peer.
pub(super) const DEVICE_PREFIX: usize = 16;

/// 256 random bits as hex: a peer id or a room secret.
pub fn random_token() -> String {
    hex::encode(rand::random::<[u8; 32]>())
}

/// Whether `value` is 64 lowercase hex characters.
pub fn is_token(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The spelling peers key a drive on, or `None` for a drive that cannot meet
/// peers: only `atomic:` / `did:ad:` drives can, a server drive (`https://…`)
/// syncs through its server.
pub fn peer_drive(drive: &str) -> Option<String> {
    let drive = identifiers::canonicalize_scheme(drive);
    (identifiers::is_resource_id(&drive) && !drive.contains(['#', '?'])).then_some(drive)
}

/// The room of a drive. Every device of the drive's members lands in the same
/// one, and the signalling service sees a hash instead of the drive. Knowing
/// the room proves nothing: a peer still has to authenticate.
pub fn automatic_room(drive: &str) -> String {
    let drive = identifiers::canonicalize_scheme(drive);
    hex::encode(Sha256::digest(format!("atomic-browser-drive-v1:{drive}")))
}

/// Ties a link to both DTLS certificates, independent of the signalling, so a
/// service that swaps certificates cannot sit in between. Each side's
/// `a=fingerprint:` values, deduplicated, sorted and joined by a comma; the
/// two results sorted and joined by `|`; SHA-256 of that.
pub fn channel_binding(local_sdp: &str, remote_sdp: &str) -> AtomicResult<String> {
    let fingerprints = |sdp: &str| -> AtomicResult<String> {
        let values: BTreeSet<&str> = sdp
            .split(['\r', '\n'])
            .filter_map(|line| line.strip_prefix("a=fingerprint:"))
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .collect();
        if values.is_empty() {
            return Err("Missing WebRTC certificate fingerprint".into());
        }
        Ok(values.into_iter().collect::<Vec<_>>().join(","))
    };
    let mut both = [fingerprints(local_sdp)?, fingerprints(remote_sdp)?];
    both.sort();
    Ok(hex::encode(Sha256::digest(both.join("|"))))
}

/// `value` as a WebSocket address, or `None` when it may not be dialled: only
/// `wss` / `https`, or `ws` / `http` on this machine.
pub fn acceptable_signaling_url(value: &str) -> Option<Url> {
    let mut url = Url::parse(value.trim()).ok()?;
    let loopback = match url.host()? {
        url::Host::Ipv4(ip) => ip.is_loopback(),
        url::Host::Ipv6(ip) => ip.is_loopback(),
        url::Host::Domain(name) => name == "localhost" || name.ends_with(".localhost"),
    };
    let scheme = match url.scheme() {
        "wss" | "https" => "wss",
        "ws" | "http" if loopback => "ws",
        _ => return None,
    };
    url.set_scheme(scheme).ok()?;
    Some(url)
}

/// Where the peers of a drive meet: the service the drive names, else
/// `/webrtc-signal` of the portal, else nowhere.
pub fn signaling_url(named_by_drive: Option<&str>, portal: Option<&str>) -> Option<Url> {
    named_by_drive
        .and_then(acceptable_signaling_url)
        .or_else(|| {
            let url = Url::parse(portal?).ok()?.join("/webrtc-signal").ok()?;
            acceptable_signaling_url(url.as_str())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    // The vectors of `flutter/test/atomic/webrtc/peer_identity_test.dart`.
    #[test]
    fn the_room_is_the_browsers_hash_of_the_canonical_drive() {
        let expected = "4abc17fc51bfa4247eb16a98fe07a4ce0e018ce9e2536e4ba9c850893f6b4b51";
        assert_eq!(automatic_room("atomic:abc123"), expected);
        assert_eq!(automatic_room("did:ad:abc123"), expected);
    }

    #[test]
    fn the_channel_binding_is_the_browsers_from_either_side() {
        let local = "v=0\r\na=fingerprint:sha-256 BB:22\r\nm=application\r\n";
        let remote = "v=0\r\na=fingerprint:sha-256 AA:11\r\n\
                      a=fingerprint:sha-256 AA:11\r\nm=application\r\n";
        let expected = "176d0d65c1e905cd706c8fe461c7e34da2f7723d67e3111f5697beba7b13d91c";
        assert_eq!(channel_binding(local, remote).unwrap(), expected);
        assert_eq!(channel_binding(remote, local).unwrap(), expected);
        assert!(channel_binding("v=0\r\n", remote).is_err());
    }

    #[test]
    fn tokens_are_random_lowercase_hex() {
        assert!(is_token(&random_token()));
        assert_ne!(random_token(), random_token());
        assert!(!is_token(&"A".repeat(64)));
        assert!(!is_token(&"a".repeat(63)));
    }

    #[test]
    fn only_resource_identifiers_meet_peers() {
        assert_eq!(peer_drive("did:ad:abc").as_deref(), Some("atomic:abc"));
        for other in [
            "https://example.com/drive",
            "atomic:agent:abc",
            "atomic:blob:abc",
            "atomic:abc?x=1",
            "atomic:abc#x",
            "atomic:",
        ] {
            assert_eq!(peer_drive(other), None, "{other}");
        }
    }

    #[test]
    fn signalling_is_secure_or_on_this_machine() {
        let accepted = |value| acceptable_signaling_url(value).map(|u| u.to_string());
        assert_eq!(
            accepted("wss://example.com/webrtc-signal").as_deref(),
            Some("wss://example.com/webrtc-signal")
        );
        assert_eq!(
            accepted(" https://example.com/s").as_deref(),
            Some("wss://example.com/s")
        );
        assert_eq!(
            accepted("http://localhost:6791/x").as_deref(),
            Some("ws://localhost:6791/x")
        );
        assert!(accepted("ws://127.0.0.1:6791/webrtc-signal").is_some());
        assert!(accepted("ws://[::1]:6791/webrtc-signal").is_some());
        for refused in [
            "ws://example.com/s",
            "http://example.com/s",
            "ws://127.0.0.1.example.com/s",
            "file:///etc/passwd",
            "not a url",
            "",
        ] {
            assert_eq!(accepted(refused), None, "{refused}");
        }
    }

    #[test]
    fn a_drive_names_its_service_else_the_portal_else_nobody() {
        let portal = Some("https://atomic.place");
        let at = |named, portal| signaling_url(named, portal).map(|u| u.to_string());
        assert_eq!(
            at(Some("wss://rendezvous.example/signal"), portal).as_deref(),
            Some("wss://rendezvous.example/signal")
        );
        for fallback in [None, Some("ws://evil.example/s"), Some("")] {
            assert_eq!(
                at(fallback, portal).as_deref(),
                Some("wss://atomic.place/webrtc-signal")
            );
            assert_eq!(at(fallback, None), None);
        }
    }
}
