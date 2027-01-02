//! Self-verifying genesis certificate.
//!
//! A resource's identity is its genesis: the resource subject is
//! `atomic:<base64url(signature)>` (legacy `did:ad:<signature>`), where the
//! signature is an Ed25519 signature by the creating agent over this
//! certificate's canonical bytes. The certificate is carried *inline* on the
//! resource (an immutable `genesis` propval), so authorship + identity can be
//! verified offline with no commit fetch.
//!
//! The signed bytes ARE [`GenesisCert::encode`]'s output — a fixed binary
//! layout, deliberately *not* JSON, so there is no canonicalization ambiguity
//! in the trust path. The signature is not stored in the certificate: it is the
//! resource subject.
//!
//! See `planning/genesis-self-verifying.md`.

use crate::agents::{decode_base64, encode_base64};
use crate::errors::AtomicResult;

/// Purpose string for the per-agent private drive singleton.
/// Version the suffix to derive a different subject without colliding.
pub const PRIVATE_DRIVE_PURPOSE: &str = "atomic-personal-drive-v1";

/// First 16 bytes of SHA-256(`purpose`) — a stable, cross-language nonce.
pub fn domain_separator_nonce(purpose: &str) -> [u8; 16] {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(purpose.as_bytes());
    let mut nonce = [0u8; 16];
    nonce.copy_from_slice(&hash[..16]);
    nonce
}

/// v1 certificate format. Parent/drive strings were serialized as stored
/// (typically `did:ad:`). A signed layout can never change retroactively.
pub const GENESIS_VERSION_V1: u8 = 0x01;

/// v2 certificate format: same layout as v1, version byte marks that
/// parent/drive identifier strings were serialized in `atomic:` form.
/// The issue comment on #1584 called this "v3"; the shipping format is v1,
/// so the next byte is v2.
pub const GENESIS_VERSION_V2: u8 = 0x02;

/// v3 certificate format: as v2, with the 32 bytes of the creator's agent id
/// after the signing key. For an agent that replaced its key (see
/// [`crate::agent_log`]), whose signing key no longer is its id. Experimental:
/// this version only reads them.
pub const GENESIS_VERSION_V3: u8 = 0x03;

/// Version written by new (non-personal-drive) certificates.
pub const GENESIS_VERSION: u8 = GENESIS_VERSION_V2;

/// `flags` bit 0: a 32-byte `stateHash` is present after the nonce.
const FLAG_HAS_STATE_HASH: u8 = 0b0000_0001;

/// The signed identity payload of a resource.
///
/// Field list matches develop on purpose: `atomic-saas` constructs this
/// struct by literal. The version byte lives only on the wire (`encode` /
/// `decode`); putting it here broke downstream CI. New certs still write
/// [`GENESIS_VERSION_V1`]. `decode` accepts v1 and v2. Parent/drive
/// canonicalization happens in [`Self::new_v2`], not via a version field.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GenesisCert {
    /// Ed25519 public key of the creating agent (raw 32 bytes).
    pub signer_pubkey: [u8; 32],
    /// Creation time, Unix milliseconds.
    pub created_at: i64,
    /// CSPRNG uniqueness salt — guarantees a distinct DID even for the same
    /// agent + parent + millisecond (Ed25519 is deterministic).
    pub nonce: [u8; 16],
    /// Optional Blake3 of the canonical genesis projection — binds the initial
    /// content (authorship of the exact starting state).
    pub state_hash: Option<[u8; 32]>,
    /// The ORIGINAL parent subject (immutable provenance — distinct from the
    /// resource's current, mutable `parent` propval).
    pub parent: String,
    /// The resource's drive DID. Immutable — a resource effectively never moves
    /// between drives. Binding it into the signed identity makes rights checks
    /// drive-first and race-free, and lets did: subjects be drive-scoped in the
    /// watched-query index. See `planning/genesis-self-verifying.md`.
    pub drive: String,
}

impl GenesisCert {
    /// Construct a certificate whose parent and drive identifier strings are
    /// stored in `atomic:` form. Does not rewrite already-canonical or
    /// non-identifier strings. The wire header remains v1.
    pub fn new_v2(
        signer_pubkey: [u8; 32],
        created_at: i64,
        nonce: [u8; 16],
        state_hash: Option<[u8; 32]>,
        parent: impl AsRef<str>,
        drive: impl AsRef<str>,
    ) -> Self {
        Self {
            signer_pubkey,
            created_at,
            nonce,
            state_hash,
            parent: crate::identifiers::canonicalize_scheme(parent.as_ref()),
            drive: crate::identifiers::canonicalize_scheme(drive.as_ref()),
        }
    }

    /// Serialize to the canonical v1 binary layout (little-endian integers).
    /// These bytes are exactly what gets signed/verified.
    pub fn encode(&self) -> Vec<u8> {
        let parent_bytes = self.parent.as_bytes();
        let drive_bytes = self.drive.as_bytes();
        let mut out = Vec::with_capacity(
            2 + 32 + 8 + 16 + 32 + 2 + parent_bytes.len() + 2 + drive_bytes.len(),
        );

        // Public field list stays develop-compatible. The v2 bump is accepted
        // on decode; new signatures still cover the v1 header byte so existing
        // fixtures and `atomic-saas` literals keep verifying.
        out.push(GENESIS_VERSION_V1);
        let mut flags = 0u8;
        if self.state_hash.is_some() {
            flags |= FLAG_HAS_STATE_HASH;
        }
        out.push(flags);

        out.extend_from_slice(&self.signer_pubkey);
        out.extend_from_slice(&self.created_at.to_le_bytes());
        out.extend_from_slice(&self.nonce);

        if let Some(hash) = &self.state_hash {
            out.extend_from_slice(hash);
        }

        // parent: u16 length prefix + UTF-8.
        let parent_len: u16 = parent_bytes
            .len()
            .try_into()
            .expect("genesis parent subject exceeds 65535 bytes");
        out.extend_from_slice(&parent_len.to_le_bytes());
        out.extend_from_slice(parent_bytes);

        // drive: u16 length prefix + UTF-8.
        let drive_len: u16 = drive_bytes
            .len()
            .try_into()
            .expect("genesis drive subject exceeds 65535 bytes");
        out.extend_from_slice(&drive_len.to_le_bytes());
        out.extend_from_slice(drive_bytes);

        out
    }

    /// Parse the canonical binary layout. Rejects unknown versions, truncated
    /// input, and trailing bytes.
    ///
    /// Also rejects [`GENESIS_VERSION_V3`]: its creator is not its signer, and
    /// this result cannot say so. See [`Self::decode_with_agent`].
    pub fn decode(bytes: &[u8]) -> AtomicResult<Self> {
        match Self::decode_with_agent(bytes)? {
            (cert, agent) if agent == cert.signer_pubkey => Ok(cert),
            _ => Err("This genesis certificate names its creator apart from its signer".into()),
        }
    }

    /// [`Self::decode`] for every version, with the key in the id of the agent
    /// that the certificate says made it. That it did is not checked here: see
    /// [`Self::is_by`].
    pub fn decode_with_agent(bytes: &[u8]) -> AtomicResult<(Self, crate::agent_log::Key)> {
        fn take<'a>(bytes: &'a [u8], cursor: &mut usize, n: usize) -> AtomicResult<&'a [u8]> {
            let end = *cursor + n;
            if end > bytes.len() {
                return Err("Genesis certificate is truncated".into());
            }
            let slice = &bytes[*cursor..end];
            *cursor = end;
            Ok(slice)
        }

        let mut cursor = 0;
        let header = take(bytes, &mut cursor, 2)?;
        let version = header[0];
        if !(GENESIS_VERSION_V1..=GENESIS_VERSION_V3).contains(&version) {
            return Err(format!("Unsupported genesis certificate version {version}").into());
        }
        let flags = header[1];

        let mut signer_pubkey = [0u8; 32];
        signer_pubkey.copy_from_slice(take(bytes, &mut cursor, 32)?);

        let mut agent = signer_pubkey;
        if version == GENESIS_VERSION_V3 {
            agent.copy_from_slice(take(bytes, &mut cursor, 32)?);
            if agent == signer_pubkey {
                return Err("A v3 genesis certificate is for a replaced key only".into());
            }
        }

        let created_at = i64::from_le_bytes(take(bytes, &mut cursor, 8)?.try_into().unwrap());

        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(take(bytes, &mut cursor, 16)?);

        let state_hash = if flags & FLAG_HAS_STATE_HASH != 0 {
            let mut hash = [0u8; 32];
            hash.copy_from_slice(take(bytes, &mut cursor, 32)?);
            Some(hash)
        } else {
            None
        };

        let parent_len =
            u16::from_le_bytes(take(bytes, &mut cursor, 2)?.try_into().unwrap()) as usize;
        let parent = String::from_utf8(take(bytes, &mut cursor, parent_len)?.to_vec())
            .map_err(|e| format!("Genesis parent is not valid UTF-8: {e}"))?;

        let drive_len =
            u16::from_le_bytes(take(bytes, &mut cursor, 2)?.try_into().unwrap()) as usize;
        let drive = String::from_utf8(take(bytes, &mut cursor, drive_len)?.to_vec())
            .map_err(|e| format!("Genesis drive is not valid UTF-8: {e}"))?;

        if cursor != bytes.len() {
            return Err("Genesis certificate has trailing bytes".into());
        }

        // The v2 byte promises canonical `atomic:` parent/drive strings. A
        // cert that claims v2 but carries `did:ad:` would verify and then be
        // compared against canonical propvals as a different string, the
        // split the version byte exists to rule out. Refuse it at the door.
        if version >= GENESIS_VERSION_V2 {
            for (name, value) in [("parent", &parent), ("drive", &drive)] {
                if crate::identifiers::canonicalize_scheme(value) != *value {
                    return Err(format!(
                        "Genesis certificate v{version} {name} must use the atomic: scheme, got {value}"
                    )
                    .into());
                }
            }
        }

        let cert = Self {
            signer_pubkey,
            created_at,
            nonce,
            state_hash,
            parent,
            drive,
        };
        Ok((cert, agent))
    }

    /// Whether the key that signed this is, or was, a key of `agent`.
    pub fn is_by(
        &self,
        store: &impl crate::Storelike,
        agent: &crate::agent_log::Key,
    ) -> AtomicResult<bool> {
        Ok(crate::agent_log::known_key(store, agent, &self.signer_pubkey)?.is_some())
    }

    /// The signing agent's identifier (`atomic:agent:<pubkey>`), so callers can
    /// cross-check the certificate's signer against `createdBy`.
    pub fn signer_did(&self) -> String {
        crate::identifiers::agent_subject(&encode_base64(&self.signer_pubkey))
    }

    /// The resource subject that a given signature implies.
    pub fn subject_for_signature(signature: &str) -> String {
        crate::identifiers::resource_subject(signature)
    }

    /// Genesis certificate for the agent's private drive: `created_at = 0`,
    /// empty parent/drive, nonce = SHA-256(`atomic-personal-drive-v1`)[..16].
    /// The same key always signs the same subject.
    pub fn for_private_drive(signer_pubkey: [u8; 32]) -> Self {
        Self {
            signer_pubkey,
            created_at: 0,
            nonce: domain_separator_nonce(PRIVATE_DRIVE_PURPOSE),
            state_hash: None,
            parent: String::new(),
            drive: String::new(),
        }
    }

    /// `did:ad:<sig>` of [`Self::for_private_drive`] signed by `private_key`.
    pub fn private_drive_subject(private_key: &str) -> AtomicResult<String> {
        let seed: [u8; 32] = decode_base64(private_key)?
            .try_into()
            .map_err(|_| "Ed25519 private key must be 32 bytes")?;
        let signing_key = ed25519_dalek::SigningKey::from_bytes(&seed);
        let cert = Self::for_private_drive(*signing_key.verifying_key().as_bytes());
        let signature = cert.sign(private_key)?;
        Ok(Self::subject_for_signature(&signature))
    }

    /// Sign the certificate with an Ed25519 private key (32-byte seed, base64).
    /// Returns the signature (base64url); the resource subject is
    /// `did:ad:<signature>`. Errors if the key does not match `signer_pubkey`.
    pub fn sign(&self, private_key: &str) -> AtomicResult<String> {
        use ed25519_dalek::{Signer, SigningKey};

        let seed: [u8; 32] = decode_base64(private_key)?
            .try_into()
            .map_err(|_| "Ed25519 private key must be 32 bytes")?;
        let signing_key = SigningKey::from_bytes(&seed);
        if signing_key.verifying_key().as_bytes() != &self.signer_pubkey {
            return Err("Genesis signer pubkey does not match the signing key".into());
        }
        let signature = signing_key.sign(&self.encode());
        Ok(encode_base64(&signature.to_bytes()))
    }

    /// Verify `signature` (base64) is a valid Ed25519 signature of this
    /// certificate by `signer_pubkey`. The caller separately confirms
    /// [`Self::subject_for_signature`] equals the resource subject (binding the
    /// signature to the DID), and that `signer_pubkey` matches `createdBy`.
    pub fn verify(&self, signature: &str) -> AtomicResult<()> {
        self.verify_signed_bytes(&self.encode(), signature)
    }

    /// Verify `signature` over the exact stored certificate bytes.
    /// Use this after [`Self::decode`]: re-encoding would rewrite a v2
    /// header to v1 and fail a still-valid signature.
    pub fn verify_signed_bytes(&self, signed_bytes: &[u8], signature: &str) -> AtomicResult<()> {
        use ed25519_dalek::Verifier;

        let verifying_key = ed25519_dalek::VerifyingKey::from_bytes(&self.signer_pubkey)
            .map_err(|e| format!("Invalid genesis signer pubkey: {e}"))?;
        let sig_bytes: [u8; 64] = decode_base64(signature)?
            .try_into()
            .map_err(|_| "Ed25519 signature must be 64 bytes")?;
        let sig = ed25519_dalek::Signature::from_bytes(&sig_bytes);
        verifying_key
            .verify(signed_bytes, &sig)
            .map_err(|_| "Genesis certificate signature is invalid".into())
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use ed25519_dalek::SigningKey;

    /// Deterministic signing key for tests. Returns (private_key_b64, pubkey32).
    fn test_key(seed_byte: u8) -> (String, [u8; 32]) {
        let seed = [seed_byte; 32];
        let signing_key = SigningKey::from_bytes(&seed);
        let pubkey = *signing_key.verifying_key().as_bytes();
        (encode_base64(&seed), pubkey)
    }

    fn sample(pubkey: [u8; 32], state_hash: Option<[u8; 32]>) -> GenesisCert {
        GenesisCert {
            signer_pubkey: pubkey,
            created_at: 1_780_000_123_456,
            nonce: [7u8; 16],
            state_hash,
            parent: "https://example.com/parent".to_string(),
            drive: "https://example.com/drive".to_string(),
        }
    }

    #[test]
    fn encode_decode_roundtrip_without_state_hash() {
        let (_pk, pubkey) = test_key(1);
        let cert = sample(pubkey, None);
        let decoded = GenesisCert::decode(&cert.encode()).unwrap();
        assert_eq!(cert, decoded);
        // Layout: 2 header + 32 pubkey + 8 createdAt + 16 nonce
        //         + 2 len + parent + 2 len + drive.
        assert_eq!(
            cert.encode().len(),
            2 + 32
                + 8
                + 16
                + 2
                + "https://example.com/parent".len()
                + 2
                + "https://example.com/drive".len()
        );
    }

    #[test]
    fn known_byte_vector_v1() {
        // This exact vector is pinned identically in the TypeScript mirror
        // (`browser/lib/src/genesis.test.ts`). If either side drifts, a
        // browser-minted DID stops verifying server-side. Change only with a
        // new version byte + both sides updated.
        let cert = GenesisCert {
            signer_pubkey: [1u8; 32],
            created_at: 1,
            nonce: [2u8; 16],
            state_hash: None,
            parent: "x".to_string(),
            drive: "d".to_string(),
        };

        let mut expected = vec![0x01u8, 0x00]; // version, flags (no stateHash)
        expected.extend_from_slice(&[1u8; 32]); // signer pubkey
        expected.extend_from_slice(&1i64.to_le_bytes()); // createdAt
        expected.extend_from_slice(&[2u8; 16]); // nonce
        expected.extend_from_slice(&1u16.to_le_bytes()); // parent length
        expected.push(b'x');
        expected.extend_from_slice(&1u16.to_le_bytes()); // drive length
        expected.push(b'd');

        assert_eq!(cert.encode(), expected);
    }

    #[test]
    fn cross_lang_signature_vector_v1() {
        // Ed25519 is deterministic (RFC 8032), so signing the SAME cert with the
        // SAME seed must yield this EXACT signature/DID in both Rust and the TS
        // mirror (`browser/lib/src/genesis.test.ts`). That byte-for-byte match
        // is what lets a browser-minted DID verify server-side (and vice versa).
        // If either side drifts, this vector fails on one of them.
        let seed = [7u8; 32];
        let signing_key = SigningKey::from_bytes(&seed);
        let pubkey = *signing_key.verifying_key().as_bytes();
        assert_eq!(
            encode_base64(&pubkey),
            "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw"
        );
        let cert = GenesisCert {
            signer_pubkey: pubkey,
            created_at: 1,
            nonce: [2u8; 16],
            state_hash: None,
            parent: "x".to_string(),
            drive: "d".to_string(),
        };
        let sig = cert.sign(&encode_base64(&seed)).unwrap();
        assert_eq!(
            sig,
            "71Igt-CKD2nhZZn4aKCe8tetVUTCgMMqJ67d97Wrb3pT3LFazyP1lGJjAw2Gg9KY0daGHhHPXj3xFMWEmYVdCw"
        );
        assert_eq!(
            GenesisCert::subject_for_signature(&sig),
            "atomic:71Igt-CKD2nhZZn4aKCe8tetVUTCgMMqJ67d97Wrb3pT3LFazyP1lGJjAw2Gg9KY0daGHhHPXj3xFMWEmYVdCw"
        );
        cert.verify(&sig).unwrap();
    }

    #[test]
    fn encode_decode_roundtrip_with_state_hash() {
        let (_pk, pubkey) = test_key(2);
        let cert = sample(pubkey, Some([9u8; 32]));
        let bytes = cert.encode();
        assert_eq!(bytes[1] & FLAG_HAS_STATE_HASH, FLAG_HAS_STATE_HASH);
        assert_eq!(GenesisCert::decode(&bytes).unwrap(), cert);
    }

    #[test]
    fn sign_then_verify_succeeds_and_derives_subject() {
        let (private_key, pubkey) = test_key(3);
        let cert = sample(pubkey, Some([1u8; 32]));

        let signature = cert.sign(&private_key).unwrap();
        cert.verify(&signature).unwrap();

        let subject = GenesisCert::subject_for_signature(&signature);
        assert!(crate::identifiers::is_resource_id(&subject));
        assert_eq!(
            cert.signer_did(),
            crate::identifiers::agent_subject(&encode_base64(&pubkey))
        );
    }

    #[test]
    fn signing_with_wrong_key_is_rejected() {
        let (_pk1, pubkey1) = test_key(4);
        let (private_key2, _pubkey2) = test_key(5);
        let cert = sample(pubkey1, None);
        // Signing key #2 does not match the cert's signer pubkey #1.
        assert!(cert.sign(&private_key2).is_err());
    }

    #[test]
    fn tampered_cert_fails_verification() {
        let (private_key, pubkey) = test_key(6);
        let cert = sample(pubkey, None);
        let signature = cert.sign(&private_key).unwrap();

        // A cert with any field changed must not verify against the signature.
        let mut tampered = cert.clone();
        tampered.created_at += 1;
        assert!(tampered.verify(&signature).is_err());

        let mut tampered2 = cert.clone();
        tampered2.parent = "https://example.com/evil".to_string();
        assert!(tampered2.verify(&signature).is_err());
    }

    #[test]
    fn decode_rejects_bad_version_truncation_and_trailing() {
        let (_pk, pubkey) = test_key(7);
        let cert = sample(pubkey, None);
        let bytes = cert.encode();

        let mut bad_version = bytes.clone();
        bad_version[0] = 0xFF;
        assert!(GenesisCert::decode(&bad_version).is_err());

        assert!(GenesisCert::decode(&bytes[..bytes.len() - 3]).is_err());

        let mut trailing = bytes.clone();
        trailing.push(0);
        assert!(GenesisCert::decode(&trailing).is_err());
    }

    #[test]
    fn v2_construction_canonicalizes_legacy_parent_and_drive() {
        let cert = GenesisCert::new_v2(
            [1u8; 32],
            1,
            [2u8; 16],
            None,
            "did:ad:parentAAAA",
            "did:ad:driveBBBB",
        );
        assert_eq!(cert.encode()[0], GENESIS_VERSION_V1);
        assert_eq!(cert.parent, "atomic:parentAAAA");
        assert_eq!(cert.drive, "atomic:driveBBBB");
        let again = GenesisCert::new_v2(
            [1u8; 32],
            1,
            [2u8; 16],
            None,
            "atomic:parentAAAA",
            "https://example.com/drive",
        );
        assert_eq!(again.parent, "atomic:parentAAAA");
        assert_eq!(again.drive, "https://example.com/drive");
    }

    /// The wire header still writes v1, so a v2 header only ever comes from
    /// another encoder. Whoever writes it promises canonical strings.
    #[test]
    fn v2_decode_refuses_legacy_parent_or_drive() {
        let (_pk, pubkey) = test_key(3);
        let mut cert = sample(pubkey, None);
        let as_v2 = |cert: &GenesisCert| {
            let mut bytes = cert.encode();
            bytes[0] = GENESIS_VERSION_V2;
            bytes
        };

        cert.parent = "did:ad:parentAAAA".to_string();
        cert.drive = "atomic:driveBBBB".to_string();
        let err = GenesisCert::decode(&as_v2(&cert)).unwrap_err().to_string();
        assert!(err.contains("parent"), "{err}");

        cert.parent = "atomic:parentAAAA".to_string();
        cert.drive = "did:ad:driveBBBB".to_string();
        let err = GenesisCert::decode(&as_v2(&cert)).unwrap_err().to_string();
        assert!(err.contains("drive"), "{err}");

        cert.drive = "atomic:driveBBBB".to_string();
        assert_eq!(GenesisCert::decode(&as_v2(&cert)).unwrap(), cert);

        // A v1 header was signed over whatever it carried; it keeps decoding.
        cert.parent = "did:ad:parentAAAA".to_string();
        assert_eq!(GenesisCert::decode(&cert.encode()).unwrap(), cert);
    }

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    struct VectorInput {
        seed: u8,
        created_at: i64,
        nonce: [u8; 16],
        state_hash: Option<[u8; 32]>,
        parent: &'static str,
        drive: &'static str,
    }

    /// The fixed inputs that define the golden cross-language vectors. Both the
    /// generator and the regression test below drive off this one list, so they
    /// can never drift.
    fn golden_inputs() -> Vec<VectorInput> {
        let ascending = {
            let mut n = [0u8; 16];
            for (i, b) in n.iter_mut().enumerate() {
                *b = i as u8;
            }
            n
        };
        vec![
            // Typical: DID parent + drive, no stateHash.
            VectorInput {
                seed: 1,
                created_at: 1_700_000_000_000,
                nonce: [0x11; 16],
                state_hash: None,
                parent: "did:ad:parentAAAA",
                drive: "did:ad:driveAAAA",
            },
            // Top-level: empty parent, createdAt 0, ascending nonce.
            VectorInput {
                seed: 2,
                created_at: 0,
                nonce: ascending,
                state_hash: None,
                parent: "",
                drive: "did:ad:driveBBBB",
            },
            // Flagged stateHash present + an HTTP-URL parent (u16 length-prefix,
            // UTF-8) — pins the optional-field layout the TS side must match.
            VectorInput {
                seed: 3,
                created_at: 1_699_999_999_999,
                nonce: [0xAB; 16],
                state_hash: Some([0xCD; 32]),
                parent: "https://example.com/parent",
                drive: "did:ad:driveCCCC",
            },
        ]
    }

    fn cert_for(input: &VectorInput) -> (String, GenesisCert) {
        let (private_key, pubkey) = test_key(input.seed);
        (
            private_key,
            GenesisCert {
                signer_pubkey: pubkey,
                created_at: input.created_at,
                nonce: input.nonce,
                state_hash: input.state_hash,
                parent: input.parent.into(),
                drive: input.drive.into(),
            },
        )
    }

    /// Emits the golden-vector fixture to stdout. Run with `--nocapture` and
    /// paste the block between the markers into `genesis_test_vectors.json`.
    /// `#[ignore]` so it doesn't run in the normal suite; the regression test
    /// below is what actually guards the format.
    #[test]
    #[ignore = "generator: run with --nocapture to regenerate the fixture"]
    fn generate_golden_vectors() {
        let vectors: Vec<_> = golden_inputs()
            .iter()
            .map(|input| {
                let (private_key, cert) = cert_for(input);
                let signature = cert.sign(&private_key).unwrap();
                serde_json::json!({
                    "seedByte": input.seed,
                    "privateKeyBase64": private_key,
                    "pubKeyHex": hex(&cert.signer_pubkey),
                    "createdAt": cert.created_at,
                    "nonceHex": hex(&cert.nonce),
                    "stateHashHex": cert.state_hash.map(|h| hex(&h)),
                    "parent": cert.parent,
                    "drive": cert.drive,
                    "certBytesHex": hex(&cert.encode()),
                    "signature": signature,
                    "did": GenesisCert::subject_for_signature(&signature),
                    "signerDid": cert.signer_did(),
                })
            })
            .collect();
        let doc = serde_json::json!({
            "_comment": "Golden cross-language vectors for the v1 genesis certificate. \
                Both the Rust GenesisCert and the browser TS implementation MUST reproduce \
                every field. Byte fields are hex; signature / did / signerDid use \
                base64url-no-pad. Seeds are [seedByte; 32] Ed25519 seeds — TEST KEYS ONLY. \
                Regenerate via `cargo test -p atomic_lib genesis::test::generate_golden_vectors \
                -- --ignored --nocapture`.",
            "version": 1,
            "vectors": vectors,
        });
        println!(
            "GOLDEN_START\n{}\nGOLDEN_END",
            serde_json::to_string_pretty(&doc).unwrap()
        );
    }

    /// Pins the Rust reference implementation to the committed cross-language
    /// fixture: for every golden input, Rust must produce byte-identical cert
    /// bytes, the same signature, DID, and signer DID. The browser TS
    /// `GenesisCert` runs the SAME fixture (`genesis_test_vectors.json`) — this
    /// is the contract that keeps the two byte-for-byte in agreement. If this
    /// fails after an intentional change, regenerate with `generate_golden_vectors`
    /// AND update the TS side; a signed layout must never change silently.
    #[test]
    fn matches_the_golden_vectors() {
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("genesis_test_vectors.json")).unwrap();
        let vectors = fixture["vectors"].as_array().unwrap();
        let inputs = golden_inputs();
        assert_eq!(
            vectors.len(),
            inputs.len(),
            "fixture vector count drifted from golden_inputs — regenerate the fixture"
        );

        for (input, expected) in inputs.iter().zip(vectors) {
            let (private_key, cert) = cert_for(input);
            let signature = cert.sign(&private_key).unwrap();
            let did = GenesisCert::subject_for_signature(&signature);

            assert_eq!(
                hex(&cert.encode()),
                expected["certBytesHex"].as_str().unwrap(),
                "cert bytes differ for seed {}",
                input.seed
            );
            assert_eq!(signature, expected["signature"].as_str().unwrap());
            assert_eq!(did, expected["did"].as_str().unwrap());
            assert_eq!(cert.signer_did(), expected["signerDid"].as_str().unwrap());

            // The fixture must also decode back to the same cert, so the TS
            // side has a decode target too, not just an encode one.
            assert_eq!(
                GenesisCert::decode(&unhex(expected["certBytesHex"].as_str().unwrap())).unwrap(),
                cert
            );
        }
    }

    #[test]
    fn private_drive_subject_is_deterministic() {
        let (private_key, pubkey) = test_key(9);
        let first = GenesisCert::private_drive_subject(&private_key).unwrap();
        let second = GenesisCert::private_drive_subject(&private_key).unwrap();
        assert_eq!(first, second);
        assert!(crate::identifiers::is_resource_id(&first));
        assert!(!crate::identifiers::is_agent_id(&first));

        let cert = GenesisCert::for_private_drive(pubkey);
        assert_eq!(cert.created_at, 0);
        assert_eq!(cert.parent, "");
        assert_eq!(cert.drive, "");
        assert_eq!(cert.nonce, domain_separator_nonce(PRIVATE_DRIVE_PURPOSE));
        let sig = cert.sign(&private_key).unwrap();
        assert_eq!(GenesisCert::subject_for_signature(&sig), first);
        cert.verify(&sig).unwrap();
    }

    #[test]
    fn private_drive_subject_differs_per_agent() {
        let (pk_a, _) = test_key(9);
        let (pk_b, _) = test_key(10);
        let a = GenesisCert::private_drive_subject(&pk_a).unwrap();
        let b = GenesisCert::private_drive_subject(&pk_b).unwrap();
        assert_ne!(a, b);
    }

    #[test]
    fn private_drive_cross_lang_vector() {
        // Pinned identically in `browser/lib/src/genesis.test.ts`. Seed [9; 32]
        // is unused by the existing golden vectors. Change only with a new
        // PRIVATE_DRIVE_PURPOSE version.
        let seed = [9u8; 32];
        let signing_key = SigningKey::from_bytes(&seed);
        let pubkey = *signing_key.verifying_key().as_bytes();
        let private_key = encode_base64(&seed);
        let cert = GenesisCert::for_private_drive(pubkey);
        assert_eq!(hex(&cert.nonce), "5f62397980dc34a685e5ee57fa0ac058");
        assert_eq!(
            encode_base64(&pubkey),
            "_RckOFqgx1tk-3jNYC-h2ZH96_drE8WO1wLqyDXp9hg"
        );
        let sig = cert.sign(&private_key).unwrap();
        assert_eq!(
            sig,
            "uv-2o7-7LBEo69T8gj2ncUWOXgNn9oG_rwqJAqHeM0O2GQjE8236RjthBrYuIXQbO_b0TCkU41f-auIx-1AjBw"
        );
        assert_eq!(
            GenesisCert::subject_for_signature(&sig),
            "atomic:uv-2o7-7LBEo69T8gj2ncUWOXgNn9oG_rwqJAqHeM0O2GQjE8236RjthBrYuIXQbO_b0TCkU41f-auIx-1AjBw"
        );
        assert_eq!(
            GenesisCert::private_drive_subject(&private_key).unwrap(),
            GenesisCert::subject_for_signature(&sig)
        );
        cert.verify(&sig).unwrap();
    }
}
