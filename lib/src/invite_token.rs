//! Stateless, user-signed invite tokens.
//!
//! A token is the base64 (standard alphabet, padded, like `btoa`) of a JSON-AD
//! object describing a "virtual" invite. The issuer signs the canonical
//! (sorted keys, minified) JSON of every field except the signature. The wire
//! format is shared with `generateInviteToken` in `@tomic/lib`.
//!
//! This module is transport- and storage-free (no database, no async). The
//! server layers acceptance records and rights checks on top of it.

use crate::{agents::Agent, errors::AtomicResult, urls, Storelike, Subject};
use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};

/// A stateless invite token that is signed by the user.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InviteToken {
    pub target: Subject,
    pub write: bool,
    pub expires_at: i64,
    pub signer: Subject,
    pub signature: String,
    /// How many different agents may accept this invite. Part of the signed
    /// payload, so the recipient cannot raise it. `None` means unlimited
    /// (and is how tokens issued before the limit existed decode).
    pub max_usages: Option<i64>,
    /// The inviter's note (`@tomic/lib` signs it when set).
    pub description: Option<String>,
    /// How the invite travels when not through a server (`webrtc` for a
    /// browser-peer invite). Signed by `@tomic/lib` when set.
    pub transport: Option<String>,
    /// The issuing server for a hosted invitation to a location-independent subject.
    pub redeem_at: Option<String>,
}

/// Signed by `@tomic/lib` for invites between browsers.
pub const REDEEM_AT: &str = "https://atomicdata.dev/properties/invite/redeemAt";
const TRANSPORT: &str = "https://atomicdata.dev/properties/invite/transport";

pub fn server_origin(raw: &str) -> AtomicResult<String> {
    let url = url::Url::parse(raw).map_err(|_| "Invalid invitation server origin")?;
    let loopback = match url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => {
            let name = name.strip_suffix('.').unwrap_or(name);
            name == "localhost" || name.ends_with(".localhost")
        }
        None => false,
    };
    if !(url.scheme() == "https" || (url.scheme() == "http" && loopback))
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Use an HTTPS server origin, or HTTP on localhost.".into());
    }
    Ok(url.origin().ascii_serialization())
}

impl InviteToken {
    /// Creates a new signed InviteToken.
    pub fn new(
        target: String,
        write: bool,
        expires_at: i64,
        signer_agent: &Agent,
        max_usages: Option<i64>,
    ) -> AtomicResult<Self> {
        Self::new_for_server(target, write, expires_at, signer_agent, max_usages, None)
    }

    pub fn new_for_server(
        target: String,
        write: bool,
        expires_at: i64,
        signer_agent: &Agent,
        max_usages: Option<i64>,
        server: Option<&str>,
    ) -> AtomicResult<Self> {
        let redeem_at = server.map(server_origin).transpose()?;
        Self::sign(
            target,
            write,
            expires_at,
            signer_agent,
            max_usages,
            redeem_at,
            None,
        )
    }

    /// An invite to a drive that is on no server: whoever opens the link meets
    /// one of the issuer's devices over WebRTC, and that device grants the
    /// access. It cannot carry a usage limit, because no server counts.
    pub fn new_for_peers(
        drive: &str,
        write: bool,
        expires_at: i64,
        signer_agent: &Agent,
    ) -> AtomicResult<Self> {
        // The browser keys the room on the canonical spelling.
        let drive = crate::identifiers::canonicalize_scheme(drive);
        Self::sign(
            drive,
            write,
            expires_at,
            signer_agent,
            None,
            None,
            Some("webrtc".into()),
        )
    }

    fn sign(
        target: String,
        write: bool,
        expires_at: i64,
        signer_agent: &Agent,
        max_usages: Option<i64>,
        redeem_at: Option<String>,
        transport: Option<String>,
    ) -> AtomicResult<Self> {
        // Normalize the target through Subject parsing so the signed string
        // matches what encode()/verify() will produce via self.target.as_str().
        let mut token = Self {
            target: Subject::from(target),
            write,
            expires_at,
            signer: signer_agent.subject.clone(),
            signature: String::new(),
            max_usages,
            description: None,
            transport,
            redeem_at,
        };

        if token.redeem_at.is_some() {
            token.redemption_origin()?;
        }
        token.signature = crate::commit::sign_message(
            &token.signable_string()?,
            signer_agent
                .private_key
                .as_ref()
                .ok_or("Agent has no private key")?,
            &signer_agent.public_key,
        )?;

        Ok(token)
    }

    /// The JSON-AD that the issuer signs: everything except the signature.
    fn signable_json(&self) -> serde_json::Map<String, serde_json::Value> {
        let mut map = serde_json::Map::new();
        map.insert(
            urls::TARGET.into(),
            serde_json::Value::String(self.target.as_str().to_string()),
        );
        map.insert(urls::WRITE_BOOL.into(), serde_json::Value::Bool(self.write));
        map.insert(
            urls::EXPIRES_AT.into(),
            serde_json::Value::Number(self.expires_at.into()),
        );
        map.insert(
            urls::SIGNER.into(),
            serde_json::Value::String(self.signer.as_str().to_string()),
        );
        // Only present when limited, so unlimited tokens keep their old bytes.
        if let Some(max) = self.max_usages {
            map.insert(
                urls::USAGES_LEFT.into(),
                serde_json::Value::Number(max.into()),
            );
        }
        // Optional keys `@tomic/lib` signs only when set: leaving them out of
        // the signed bytes made such tokens fail verification.
        if let Some(d) = &self.description {
            map.insert(
                urls::DESCRIPTION.into(),
                serde_json::Value::String(d.clone()),
            );
        }
        if let Some(t) = &self.transport {
            map.insert(TRANSPORT.into(), serde_json::Value::String(t.clone()));
        }
        if let Some(origin) = &self.redeem_at {
            map.insert(REDEEM_AT.into(), serde_json::Value::String(origin.clone()));
        }
        map
    }

    /// The exact string that is signed (canonical JSON, sorted keys).
    fn signable_string(&self) -> AtomicResult<String> {
        serde_jcs::to_string(&self.signable_json())
            .map_err(|e| format!("Failed to serialize invite data: {}", e).into())
    }

    /// Encodes the InviteToken into a base64 string.
    pub fn encode(&self) -> AtomicResult<String> {
        let mut map = self.signable_json();
        map.insert(
            urls::SIGNATURE.into(),
            serde_json::Value::String(self.signature.clone()),
        );

        let bytes = serde_json::to_vec(&map)
            .map_err(|e| format!("Failed to serialize invite token: {}", e))?;

        Ok(general_purpose::STANDARD.encode(bytes))
    }

    /// Decodes a base64 encoded JSON-AD token into an InviteToken.
    pub fn decode(token: &str) -> AtomicResult<Self> {
        let bytes = general_purpose::STANDARD
            .decode(token)
            .map_err(|e| format!("Invalid base64 in invite token: {}", e))?;

        let json: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|e| format!("Invalid JSON in invite token: {}", e))?;

        let target = json
            .get(urls::TARGET)
            .ok_or("Missing target in invite token")?
            .as_str()
            .ok_or("Target must be a string")?
            .to_string();
        let target = Subject::from(target);

        let write = json
            .get(urls::WRITE_BOOL)
            .ok_or("Missing write in invite token")?
            .as_bool()
            .ok_or("Write must be a boolean")?;

        let expires_at = json
            .get(urls::EXPIRES_AT)
            .ok_or("Missing expires_at in invite token")?
            .as_i64()
            .ok_or("Expires_at must be an integer")?;

        let signer_str = json
            .get(urls::SIGNER)
            .ok_or("Missing signer in invite token")?
            .as_str()
            .ok_or("Signer must be a string")?
            .to_string();
        let signer = Subject::from(signer_str);

        let signature = json
            .get(urls::SIGNATURE)
            .ok_or("Missing signature in invite token")?
            .as_str()
            .ok_or("Signature must be a string")?
            .to_string();

        let max_usages = match json.get(urls::USAGES_LEFT) {
            None | Some(serde_json::Value::Null) => None,
            Some(v) => Some(
                v.as_i64()
                    .filter(|n| *n >= 0)
                    .ok_or("Usages must be a non-negative integer")?,
            ),
        };

        let text = |key: &str| -> AtomicResult<Option<String>> {
            match json.get(key) {
                None | Some(serde_json::Value::Null) => Ok(None),
                Some(v) => Ok(Some(
                    v.as_str()
                        .ok_or_else(|| format!("{key} must be a string in invite token"))?
                        .to_string(),
                )),
            }
        };
        let description = text(urls::DESCRIPTION)?;
        let transport = text(TRANSPORT)?;

        Ok(Self {
            target,
            write,
            expires_at,
            signer,
            signature,
            max_usages,
            description,
            transport,
            redeem_at: text(REDEEM_AT)?,
        })
    }

    /// Verifies expiry, the signature and that the signer may still write the
    /// target, all against `store`. Needs no network: the signer's public key
    /// is read from its `did:ad:agent:` subject when the store lacks the
    /// agent resource. Shared by the server's `/invites` endpoint and the
    /// peer-to-peer `INVITE` frame (`sync::invite`).
    pub async fn verify(&self, store: &impl Storelike) -> AtomicResult<()> {
        tracing::debug!(
            "Verifying invite token: signer={}, target={}, expires_at={}",
            self.signer,
            self.target,
            self.expires_at
        );

        self.check_expiry(crate::utils::now())?;
        self.verify_signer(store)?;
        self.check_signer_may_write(store).await
    }

    /// Verifies the signature against the key that the signer uses now.
    pub fn verify_signer(&self, store: &impl Storelike) -> AtomicResult<()> {
        // The key that signed is the identity being claimed. A `did:ad:agent:`
        // subject and a legacy `https://host/agents/{key}` URL both carry it, and
        // rights checks treat either as that same agent, so it is taken from the
        // subject itself: a resource stored or fetched at such a URL may carry
        // any `publicKey`, and must not decide whose invite this is. A signer
        // that names no key is refused, not looked up.
        let agent = crate::agent_log::agent_id(self.signer.as_str())
            .ok_or_else(|| format!("Invite issuer ({}) names no public key", self.signer))?;
        let key = crate::agent_log::current_key(store, &agent)?;
        self.verify_signature(&crate::agents::encode_base64(&key))
    }

    /// Errors unless the signer may still write the target in `store`.
    pub async fn check_signer_may_write(&self, store: &impl Storelike) -> AtomicResult<()> {
        let target_resource = store
            .get_resource(&self.target.clone())
            .await
            .map_err(|_| format!("Target resource not found: {}", self.target))?;

        crate::hierarchy::check_write(
            store,
            &target_resource,
            &crate::agents::ForAgent::AgentSubject(self.signer.clone()),
        )
        .await
        .map_err(|_| {
            format!(
                "Invite issuer ( { } ) no longer has write rights to the target resource ( { } )",
                self.signer, self.target
            )
        })?;
        Ok(())
    }

    /// A URL target names its own authority. A DID carries no network authority
    /// unless the inviter explicitly signed one.
    pub fn redemption_origin(&self) -> AtomicResult<Option<String>> {
        let target = url::Url::parse(self.target.as_str())
            .ok()
            .filter(|url| matches!(url.scheme(), "http" | "https"));
        let target = target
            .map(|url| server_origin(&url.origin().ascii_serialization()))
            .transpose()?;
        let signed = self.redeem_at.as_deref().map(server_origin).transpose()?;
        if let (Some(target), Some(signed)) = (&target, &signed) {
            if target != signed {
                return Err("The invitation names conflicting servers".into());
            }
        }
        Ok(signed.or(target))
    }

    /// Match the independently configured destination before releasing credentials.
    pub fn check_redemption_server(&self, candidate: &str) -> AtomicResult<String> {
        let origin = self
            .redemption_origin()?
            .ok_or("This invitation has no signed server.")?;
        if server_origin(candidate)? != origin {
            return Err(format!("Connect to {origin} to open this invitation.").into());
        }
        Ok(origin)
    }

    /// A global usage limit requires one durable ledger. Old limited DID
    /// tokens do not identify one and must be reissued.
    pub fn check_http_redemption(&self, server: &str) -> AtomicResult<()> {
        if self.redeem_at.is_some() || self.max_usages.is_some() {
            self.check_redemption_server(server)?;
        }
        Ok(())
    }

    /// Only the issuing server has an atomic ledger of distinct acceptances.
    pub fn check_peer_redemption(&self) -> AtomicResult<()> {
        if self.redeem_at.is_some() {
            return Err("Open this invitation on its issuing server.".into());
        }
        if self.max_usages.is_some() {
            return Err(
                "Open this invitation on its issuing server to apply the usage limit.".into(),
            );
        }
        Ok(())
    }

    /// Errors when the token has expired at `now` (Unix milliseconds).
    pub fn check_expiry(&self, now: i64) -> AtomicResult<()> {
        if self.expires_at < now {
            return Err("Invite token has expired".into());
        }
        Ok(())
    }

    /// The signer's public key as embedded in a `did:ad:agent:` subject, if it
    /// is one. They may have replaced it: see [`Self::verify_signer`].
    pub fn signer_public_key(&self) -> Option<&str> {
        self.signer.agent_public_key()
    }

    /// Verifies the signature against the signer's base64 public key.
    pub fn verify_signature(&self, public_key: &str) -> AtomicResult<()> {
        use ed25519_dalek::{Signature, Verifier, VerifyingKey};
        let serialized = self.signable_string()?;
        let invalid = || "Invalid signature in invite token";
        let key_bytes: [u8; 32] = crate::agents::decode_base64(public_key)?
            .try_into()
            .map_err(|_| invalid())?;
        let key = VerifyingKey::from_bytes(&key_bytes).map_err(|_| invalid())?;
        let sig_bytes: [u8; 64] = crate::agents::decode_base64(&self.signature)?
            .try_into()
            .map_err(|_| invalid())?;
        key.verify(serialized.as_bytes(), &Signature::from_bytes(&sig_bytes))
            .map_err(|_| invalid().into())
    }
}

/// Adds the requested rights to the target resource, as the store's agent.
/// Overwrites the target resource to include the new rights.
/// Checks if the Agent has a valid URL.
/// Will not throw an error if the Agent already has the rights.
pub async fn add_rights(
    agent: &str,
    target: &str,
    write: bool,
    store: &impl Storelike,
) -> AtomicResult<()> {
    grant_rights(agent, target, write, store).await.map(|_| ())
}

/// [`add_rights`], returning the signed commit so a caller that keeps an
/// outbox can queue it (nothing is queued when the agent already had the
/// right: the commit is then empty and unsigned).
#[tracing::instrument(skip(store))]
pub async fn grant_rights(
    agent: &str,
    target: &str,
    write: bool,
    store: &impl Storelike,
) -> AtomicResult<crate::commit::CommitResponse> {
    // Clients read the list as it is written, so one agent has one spelling
    // in it, whichever the request that got here was authenticated with.
    let agent = crate::identifiers::canonicalize_scheme(agent);
    let agent_subject = Subject::from_raw(&agent, store.get_base_domain().as_deref());
    if !agent_subject.is_did() {
        crate::utils::check_valid_url(&agent)?;
    }
    let mut target = store.get_resource(&target.into()).await?;
    let right = if write { urls::WRITE } else { urls::READ };

    let listed = target
        .get_subjects(right)
        .iter()
        .any(|s| crate::agents::same_agent(s, &agent));
    if !listed {
        target.push(right, agent.as_str().into(), true)?;
    }
    target
        .save_locally(store)
        .await
        .map_err(|e| format!("Unable to save updated target resource. {}", e).into())
}

#[cfg(test)]
mod test {
    use super::*;

    fn agent() -> Agent {
        Agent::new(Some("inviter")).unwrap()
    }

    #[test]
    fn created_token_verifies_with_the_lib() {
        let agent = agent();
        let token = InviteToken::new(
            "https://example.com/drive".into(),
            true,
            4_102_444_800_000,
            &agent,
            Some(3),
        )
        .unwrap();
        let decoded = InviteToken::decode(&token.encode().unwrap()).unwrap();
        assert_eq!(decoded.max_usages, Some(3));
        assert!(decoded.write);
        decoded.verify_signature(&agent.public_key).unwrap();
        decoded.check_expiry(1).unwrap();
        assert!(decoded.check_expiry(4_102_444_800_001).is_err());

        let mut tampered = decoded.clone();
        tampered.max_usages = Some(1000);
        assert!(tampered.verify_signature(&agent.public_key).is_err());
        tampered.max_usages = None;
        assert!(tampered.verify_signature(&agent.public_key).is_err());
        assert!(decoded
            .verify_signature(&Agent::new(None).unwrap().public_key)
            .is_err());
    }

    /// An invite names its issuer by a legacy `https://host/agents/{key}` URL.
    /// Whoever controls a resource at that URL could put their own `publicKey`
    /// in it, so the key must come from the URL, never from the resource.
    #[tokio::test]
    async fn a_legacy_signer_url_is_verified_against_the_key_in_the_url() {
        let alice = agent();
        let bob = Agent::new(Some("bob")).unwrap();
        let mut token = InviteToken::new(
            "https://example.com/drive".into(),
            true,
            4_102_444_800_000,
            &bob,
            None,
        )
        .unwrap();
        token.signer = Subject::from(format!(
            "https://attacker.example/agents/{}",
            alice.public_key
        ));
        // Bob signs a token that names alice's URL as its issuer.
        token.signature = crate::commit::sign_message(
            &token.signable_string().unwrap(),
            bob.private_key.as_ref().unwrap(),
            &bob.public_key,
        )
        .unwrap();

        let store = crate::Store::init().await.unwrap();
        let error = token.verify(&store).await.unwrap_err().to_string();
        assert!(error.contains("Invalid signature"), "{error}");
    }

    #[tokio::test]
    async fn a_signer_that_names_no_key_is_refused_without_a_lookup() {
        let mut token = InviteToken::new(
            "https://example.com/drive".into(),
            true,
            4_102_444_800_000,
            &agent(),
            None,
        )
        .unwrap();
        token.signer = Subject::from("https://attacker.example/someone".to_string());

        let store = crate::Store::init().await.unwrap();
        let error = token.verify(&store).await.unwrap_err().to_string();
        assert!(error.contains("names no public key"), "{error}");
    }

    #[test]
    fn only_unlimited_invites_may_be_redeemed_by_a_peer() {
        let issuer = agent();
        for (limit, allowed) in [(None, true), (Some(1), false), (Some(3), false)] {
            let token = InviteToken::new("did:ad:drive".into(), false, 10, &issuer, limit).unwrap();
            assert_eq!(token.check_peer_redemption().is_ok(), allowed);
        }
    }

    #[test]
    fn the_inviter_binds_the_redemption_authority() {
        let issuer = agent();
        let token = InviteToken::new_for_server(
            "did:ad:drive".into(),
            false,
            10,
            &issuer,
            Some(1),
            Some("https://team.example:443/"),
        )
        .unwrap();
        let mut parsed = InviteToken::decode(&token.encode().unwrap()).unwrap();
        assert_eq!(
            parsed.redemption_origin().unwrap().as_deref(),
            Some("https://team.example")
        );
        parsed
            .verify_signature(parsed.signer_public_key().unwrap())
            .unwrap();
        assert!(parsed.check_peer_redemption().is_err());
        assert!(parsed
            .check_redemption_server("https://team.example:443/")
            .is_ok());
        assert!(parsed
            .check_redemption_server("https://team.example:8443")
            .is_err());
        assert!(parsed
            .check_redemption_server("https://other.example")
            .is_err());
        parsed.redeem_at = Some("https://other.example".into());
        assert!(parsed.verify_signature(&issuer.public_key).is_err());
        assert!(InviteToken::new_for_server(
            "https://team.example/drive".into(),
            false,
            10,
            &issuer,
            None,
            Some("https://other.example")
        )
        .is_err());
        let legacy = InviteToken::new("did:ad:drive".into(), false, 10, &issuer, None).unwrap();
        assert_eq!(legacy.redemption_origin().unwrap(), None);
        assert!(server_origin("https://example.test/path").is_err());
        assert_eq!(
            server_origin("http://atomic.localhost:9883/").unwrap(),
            "http://atomic.localhost:9883"
        );
        assert!(server_origin("http://localhost.example").is_err());
    }

    /// Builds a token the way `generateInviteToken` of `@tomic/lib` does:
    /// `fast-json-stable-stringify` of the signable object (keys sorted, no
    /// whitespace), signed, then `btoa(JSON.stringify({...signable, signature}))`
    /// (insertion order: target, write, expiresAt, signer, [usagesLeft], signature).
    /// Keys are generated at run time; the JSON text is written out literally.
    #[test]
    fn accepts_the_tomic_lib_wire_format() {
        let agent = agent();
        let signer = agent.subject.to_string();
        let target = "https://example.com/drive";
        let expires = 4_102_444_800_000_i64;

        // fast-json-stable-stringify output, sorted by key.
        let signable = format!(
            concat!(
                "{{\"https://atomicdata.dev/properties/invite/expiresAt\":{expires},",
                "\"https://atomicdata.dev/properties/invite/target\":\"{target}\",",
                "\"https://atomicdata.dev/properties/invite/usagesLeft\":2,",
                "\"https://atomicdata.dev/properties/invite/write\":false,",
                "\"https://atomicdata.dev/properties/signer\":\"{signer}\"}}"
            ),
            signer = signer,
            expires = expires,
            target = target,
        );
        let signature = crate::commit::sign_message(
            &signable,
            agent.private_key.as_ref().unwrap(),
            &agent.public_key,
        )
        .unwrap();
        // JSON.stringify keeps insertion order, not sorted order.
        let json = format!(
            concat!(
                "{{\"https://atomicdata.dev/properties/invite/target\":\"{target}\",",
                "\"https://atomicdata.dev/properties/invite/write\":false,",
                "\"https://atomicdata.dev/properties/invite/expiresAt\":{expires},",
                "\"https://atomicdata.dev/properties/signer\":\"{signer}\",",
                "\"https://atomicdata.dev/properties/invite/usagesLeft\":2,",
                "\"https://atomicdata.dev/properties/signature\":\"{signature}\"}}"
            ),
            target = target,
            expires = expires,
            signer = signer,
            signature = signature,
        );
        let ts_token = general_purpose::STANDARD.encode(json.as_bytes());
        assert_eq!(ts_token.len() % 4, 0, "btoa pads");

        let decoded = InviteToken::decode(&ts_token).unwrap();
        assert_eq!(decoded.max_usages, Some(2));
        decoded.verify_signature(&agent.public_key).unwrap();

        // And the lib signs byte-identical signable data and signature
        // (ed25519 is deterministic), so TS can verify what the lib creates.
        let ours = InviteToken::new(target.into(), false, expires, &agent, Some(2)).unwrap();
        assert_eq!(ours.signable_string().unwrap(), signable);
        assert_eq!(ours.signature, signature);
    }

    #[test]
    fn signs_the_description_and_transport_tomic_lib_adds() {
        let agent = agent();
        let signer = agent.subject.to_string();
        let target = "did:ad:drive";
        let expires = 4_102_444_800_000_i64;
        // fast-json-stable-stringify of a browser-peer invite with a note.
        let signable = format!(
            concat!(
                "{{\"https://atomicdata.dev/properties/description\":\"Come review\",",
                "\"https://atomicdata.dev/properties/invite/expiresAt\":{expires},",
                "\"https://atomicdata.dev/properties/invite/target\":\"{target}\",",
                "\"https://atomicdata.dev/properties/invite/transport\":\"webrtc\",",
                "\"https://atomicdata.dev/properties/invite/write\":true,",
                "\"https://atomicdata.dev/properties/signer\":\"{signer}\"}}"
            ),
            signer = signer,
            expires = expires,
            target = target,
        );
        let signature = crate::commit::sign_message(
            &signable,
            agent.private_key.as_ref().unwrap(),
            &agent.public_key,
        )
        .unwrap();
        let mut map: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&signable).unwrap();
        map.insert(urls::SIGNATURE.into(), signature.into());
        let ts_token = general_purpose::STANDARD.encode(serde_json::to_vec(&map).unwrap());

        let decoded = InviteToken::decode(&ts_token).unwrap();
        assert_eq!(decoded.description.as_deref(), Some("Come review"));
        assert_eq!(decoded.transport.as_deref(), Some("webrtc"));
        decoded.verify_signature(&agent.public_key).unwrap();
        // Re-encoding keeps both keys, so the token still verifies.
        let again = InviteToken::decode(&decoded.encode().unwrap()).unwrap();
        again.verify_signature(&agent.public_key).unwrap();
    }
}
