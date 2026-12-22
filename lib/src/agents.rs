//! Logic for Agents
//! Agents are actors (such as users) that can edit content.
//! https://docs.atomicdata.dev/commits/concepts.html

use base64::{engine::general_purpose, Engine};
use serde::{Deserialize, Serialize};

use crate::{errors::AtomicResult, urls, Resource, Value};

#[derive(Serialize, Deserialize)]
struct DecodedSecret {
    #[serde(rename = "privateKey")]
    private_key: String,
    subject: crate::Subject,
    /// The web app (`@tomic/lib` `decodeSecret`) spells it `initialDrive`.
    #[serde(skip_serializing_if = "Option::is_none", alias = "initialDrive")]
    initial_drive: Option<crate::Subject>,
}

/// None represents no right checks will be performed, effectively SUDO mode.
#[derive(Clone, Debug, PartialEq)]
pub enum ForAgent {
    /// The Subject URL/DID agent that is performing the action.
    AgentSubject(crate::Subject),
    /// Allows all checks to pass.
    /// See [urls::SUDO_AGENT]
    Sudo,
    /// Public Agent, most strict.
    /// See [urls::PUBLIC_AGENT]
    Public,
}

impl std::fmt::Display for ForAgent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ForAgent::AgentSubject(subject) => write!(f, "{}", subject),
            ForAgent::Sudo => write!(f, "{}", urls::SUDO_AGENT),
            ForAgent::Public => write!(f, "{}", urls::PUBLIC_AGENT),
        }
    }
}

impl<T: Into<String>> From<T> for ForAgent {
    fn from(subject: T) -> Self {
        let subject_str = subject.into();
        if subject_str == urls::SUDO_AGENT {
            ForAgent::Sudo
        } else if subject_str == urls::PUBLIC_AGENT {
            ForAgent::Public
        } else {
            ForAgent::AgentSubject(crate::Subject::from_raw(&subject_str, None))
        }
    }
}

/// A key this process cannot read, only ask to sign: a browser's
/// non-extractable WebCrypto key. Takes the message, answers the raw 64-byte
/// Ed25519 signature.
#[cfg(target_arch = "wasm32")]
pub type KeyHolder = std::rc::Rc<
    dyn Fn(Vec<u8>) -> std::pin::Pin<Box<dyn std::future::Future<Output = AtomicResult<Vec<u8>>>>>,
>;

#[cfg(target_arch = "wasm32")]
thread_local! {
    /// The agent (by public key) whose key is held outside, and its holder.
    static KEY_HOLDER: std::cell::RefCell<Option<(String, KeyHolder)>> =
        const { std::cell::RefCell::new(None) };
}

/// While this lives, [`sign_as`] signs for the agent with `public_key`
/// through `holder` when the [`Agent`] has no private key. Dropping it puts
/// back the holder that was there before.
#[cfg(target_arch = "wasm32")]
pub struct HeldKey(Option<(String, KeyHolder)>);

#[cfg(target_arch = "wasm32")]
impl HeldKey {
    pub fn install(public_key: &str, holder: KeyHolder) -> Self {
        Self(KEY_HOLDER.with(|slot| slot.replace(Some((public_key.to_string(), holder)))))
    }
}

#[cfg(target_arch = "wasm32")]
impl Drop for HeldKey {
    fn drop(&mut self) {
        KEY_HOLDER.with(|slot| *slot.borrow_mut() = self.0.take());
    }
}

/// Signs `message` as `agent` and returns the signature (base64url): with
/// the agent's private key, or, in a browser, through the holder of its key
/// ([`HeldKey`]). A signature from a holder is checked against the agent's
/// public key before it is used.
pub(crate) async fn sign_as(agent: &Agent, message: &[u8]) -> AtomicResult<String> {
    if let Some(private_key) = &agent.private_key {
        use ed25519_dalek::{Signer, SigningKey};
        let seed: [u8; 32] = decode_base64(private_key)?
            .try_into()
            .map_err(|_| "Ed25519 private key must be 32 bytes")?;
        let key = SigningKey::from_bytes(&seed);
        if key.verifying_key().as_bytes() != decode_base64(&agent.public_key)?.as_slice() {
            return Err("Public key does not match private key".into());
        }
        return Ok(encode_base64(&key.sign(message).to_bytes()));
    }
    #[cfg(target_arch = "wasm32")]
    {
        let holder = KEY_HOLDER.with(|slot| {
            slot.borrow()
                .as_ref()
                .filter(|(public_key, _)| *public_key == agent.public_key)
                .map(|(_, holder)| holder.clone())
        });
        if let Some(holder) = holder {
            use ed25519_dalek::{Signature, VerifyingKey};
            let signature: [u8; 64] = holder(message.to_vec())
                .await?
                .try_into()
                .map_err(|_| "The key holder did not answer with a 64-byte signature")?;
            let public_key: [u8; 32] = decode_base64(&agent.public_key)?
                .try_into()
                .map_err(|_| "Agent public key must be 32 bytes")?;
            VerifyingKey::from_bytes(&public_key)
                .and_then(|key| key.verify_strict(message, &Signature::from_bytes(&signature)))
                .map_err(|_| "The key holder signed with another key than the agent's")?;
            return Ok(encode_base64(&signature));
        }
    }
    Err("No private key in agent".into())
}

/// An Agent can be thought of as a User. Agents are used for authentication and authorization.
/// The private key of the Agent is used to sign [crate::Commit]s.
#[derive(Clone)]
pub struct Agent {
    /// Private key for signing commits
    pub private_key: Option<String>,
    /// Used for validating commit signatures and for the username.
    pub public_key: String,
    /// URL / DID of the Agent
    pub subject: crate::Subject,
    pub created_at: i64,
    pub name: Option<String>,
    /// The DID of the drive that should be opened by default for this agent.
    pub initial_drive: Option<crate::Subject>,
}

/// Hand-written so the private key never reaches a log line or an error
/// message through `{:?}`.
impl std::fmt::Debug for Agent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Agent")
            .field(
                "private_key",
                &self.private_key.as_ref().map(|_| "[redacted]"),
            )
            .field("public_key", &self.public_key)
            .field("subject", &self.subject)
            .field("created_at", &self.created_at)
            .field("name", &self.name)
            .field("initial_drive", &self.initial_drive)
            .finish()
    }
}

impl Agent {
    /// Converts Agent to Resource.
    /// Does not include private key, only public.
    pub fn to_resource(&self) -> AtomicResult<Resource> {
        let mut resource = Resource::new(self.subject.to_string());
        resource.set_class(urls::AGENT)?;
        resource.set_subject(self.subject.to_string());
        if let Some(name) = &self.name {
            resource.set_unsafe(crate::urls::NAME.into(), Value::String(name.into()))?;
        }
        resource.set_unsafe(
            crate::urls::PUBLIC_KEY.into(),
            Value::String(self.public_key.clone()),
        )?;
        // Agents must be read by anyone when validating their keys
        resource.push(crate::urls::READ, urls::PUBLIC_AGENT.into(), true)?;
        resource.set_unsafe(
            crate::urls::CREATED_AT.into(),
            Value::Timestamp(self.created_at),
        )?;
        if let Some(initial_drive) = &self.initial_drive {
            resource.set_unsafe(
                urls::DRIVES.into(),
                Value::ResourceArray(vec![crate::values::SubResource::Subject(
                    initial_drive.clone(),
                )]),
            )?;
            resource.set_unsafe(
                urls::PRIVATE_DRIVE.into(),
                Value::AtomicUrl(initial_drive.to_string().into()),
            )?;
        }
        Ok(resource)
    }

    /// Creates a new Agent, generates a new Keypair.
    pub fn new(name: Option<&str>) -> AtomicResult<Agent> {
        let keypair = generate_keypair()?;

        Agent::new_from_private_key(name, &keypair.private)
    }

    /// Creates a new Agent with a DID identifier.
    /// Derives the public key from the private key.
    pub fn new_from_private_key(name: Option<&str>, private_key: &str) -> AtomicResult<Agent> {
        let keypair = generate_public_key(private_key);
        let did_string = crate::identifiers::agent_subject(&keypair.public);
        let subject = crate::Subject::from_raw(&did_string, None);

        Ok(Agent {
            private_key: Some(keypair.private),
            public_key: keypair.public.clone(),
            subject,
            name: name.map(|x| x.to_owned()),
            created_at: crate::utils::now(),
            initial_drive: None,
        })
    }

    /// Creates a new Agent with a DID identifier from a public key.
    /// This will not be able to write, because there is no private key.
    pub fn new_from_public_key(public_key: &str) -> AtomicResult<Agent> {
        verify_public_key(public_key)?;
        let did_string = crate::identifiers::agent_subject(public_key);
        let subject = crate::Subject::from_raw(&did_string, None);

        Ok(Agent {
            private_key: None,
            public_key: public_key.into(),
            subject,
            name: None,
            created_at: crate::utils::now(),
            initial_drive: None,
        })
    }

    /// Reads a secret as people paste it: a mail or notes app may have
    /// wrapped it over several lines, or put it in quotes, and a copy can
    /// pick up invisible characters. The decoded JSON itself is accepted too.
    pub fn from_secret(secret_b64: &str) -> AtomicResult<Agent> {
        let pasted = unwrap_pasted_secret(secret_b64);
        let agent_bytes = if pasted.starts_with('{') {
            pasted.as_bytes().to_vec()
        } else {
            let compact: String = pasted
                .chars()
                .filter(|c| !c.is_whitespace() && !is_invisible(*c))
                .collect();
            decode_base64(&compact)?
        };
        let decoded: DecodedSecret = serde_json::from_slice(&agent_bytes)
            .map_err(|e| format!("Invalid secret: not a whole secret ({e})"))?;
        // `generate_public_key` panics on a key that is not 32 bytes; a pasted
        // secret is input, and a cut-off key must be an error, not a crash.
        let key_len = decode_base64(&decoded.private_key)
            .map_err(|_| "Invalid secret: its private key is not valid base64")?
            .len();
        if key_len != 32 {
            return Err(format!(
                "Invalid secret: its private key is {key_len} bytes, an Ed25519 key is 32"
            )
            .into());
        }
        // Migrate legacy HTTP agent subjects (https://server/agents/{pubkey}) to did:ad:agent:{pubkey}
        let subject = migrate_legacy_agent_subject(decoded.subject.as_str());
        let agent = Agent {
            private_key: Some(decoded.private_key.clone()),
            public_key: generate_public_key(&decoded.private_key).public,
            subject: crate::Subject::from_raw(&subject, None),
            name: None,
            created_at: crate::utils::now(),
            initial_drive: decoded.initial_drive,
        };
        Ok(agent)
    }

    pub fn from_private_key_and_subject(private_key: &str, subject: &str) -> AtomicResult<Agent> {
        let keypair = generate_public_key(private_key);

        Ok(Agent {
            private_key: Some(keypair.private),
            public_key: keypair.public.clone(),
            subject: subject.into(),
            name: None,
            created_at: crate::utils::now(),
            initial_drive: None,
        })
    }

    pub fn build_secret(&self) -> AtomicResult<String> {
        let decoded_secret = DecodedSecret {
            private_key: self.private_key.clone().ok_or("No private key on agent")?,
            subject: self.subject.clone(),
            initial_drive: self.initial_drive.clone(),
        };

        let vec = serde_json::to_vec(&decoded_secret)?;
        let encoded_secret = encode_base64(&vec);
        Ok(encoded_secret)
    }
}

/// keypair, serialized using base64
pub struct Pair {
    pub private: String,
    pub public: String,
}

/// Returns a new random keypair.
fn generate_keypair() -> AtomicResult<Pair> {
    use ed25519_dalek::SigningKey;
    use rand::{rngs::OsRng, RngCore};

    // ed25519-dalek 3 takes a rand_core 0.10 RNG; draw the seed from rand 0.8
    // the same way `SigningKey::generate` does.
    let mut seed = [0u8; 32];
    OsRng.fill_bytes(&mut seed);
    let signing_key = SigningKey::from_bytes(&seed);
    let public_key = signing_key.verifying_key();
    Ok(Pair {
        private: encode_base64(signing_key.as_bytes()),
        public: encode_base64(public_key.as_bytes()),
    })
}

/// Returns a Key Pair (including public key) from a private key, base64 encoded.
pub fn generate_public_key(private_key: &str) -> Pair {
    use ed25519_dalek::SigningKey;

    let private_key_bytes = decode_base64(private_key).unwrap();
    let seed: [u8; 32] = private_key_bytes
        .try_into()
        .expect("Ed25519 private key must be 32 bytes");
    let signing_key = SigningKey::from_bytes(&seed);
    let public_key = signing_key.verifying_key();
    Pair {
        private: encode_base64(signing_key.as_bytes()),
        public: encode_base64(public_key.as_bytes()),
    }
}

/// Zero-width characters that a copy from a web page or chat app can carry.
fn is_invisible(c: char) -> bool {
    matches!(
        c,
        '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}' | '\u{FEFF}'
    )
}

/// A pasted secret without the spaces and quotes around it.
fn unwrap_pasted_secret(raw: &str) -> &str {
    let mut s = raw.trim_matches(|c: char| c.is_whitespace() || is_invisible(c));
    for (open, close) in [('"', '"'), ('\'', '\''), ('`', '`'), ('“', '”'), ('‘', '’')] {
        if s.chars().count() >= 2 && s.starts_with(open) && s.ends_with(close) {
            s = s[open.len_utf8()..s.len() - close.len_utf8()]
                .trim_matches(|c: char| c.is_whitespace() || is_invisible(c));
            break;
        }
    }
    s
}

/// Decodes base64 used throughout Atomic Data for keys, signatures and the
/// identifiers derived from them (`did:ad:…`).
///
/// Accepts BOTH the URL-safe alphabet (`-` `_`, the canonical encoding, see
/// [`encode_base64`]) and the legacy standard alphabet (`+` `/`), with or
/// without `=` padding. The leniency means data written before the switch to
/// URL-safe still decodes, so a mixed store doesn't hard-fail.
pub fn decode_base64(string: &str) -> AtomicResult<Vec<u8>> {
    // Normalise the URL-safe alphabet back to the standard one, then re-pad to
    // a multiple of 4 so a single `STANDARD` decoder handles every variant.
    let standard_alphabet: String = string
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    let trimmed = standard_alphabet.trim_end_matches('=');
    let pad = (4 - trimmed.len() % 4) % 4;
    let padded = format!("{}{}", trimmed, "=".repeat(pad));

    let vec = general_purpose::STANDARD
        .decode(padded)
        .map_err(|e| format!("Invalid key. Not valid Base64. {}", e))?;
    Ok(vec)
}

/// Encodes bytes as **URL-safe, unpadded** base64 (RFC 4648 §5 — alphabet
/// `A–Z a–z 0–9 - _`, no `=`). This is what makes `did:ad:…` identifiers safe to
/// drop into URLs verbatim: the standard alphabet's `+` (which form-decoders
/// turn into a space) and `/` would otherwise corrupt a subject on round-trip
/// through a query string. Used for keys, signatures and every derived
/// identifier; [`decode_base64`] still accepts the old standard encoding.
pub fn encode_base64(bytes: &[u8]) -> String {
    general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Signs a message using the private key.
pub fn sign_message(message: &[u8], private_key: &str) -> AtomicResult<String> {
    use ed25519_dalek::{Signer, SigningKey};

    let private_key_bytes = decode_base64(private_key)?;
    let seed: [u8; 32] = private_key_bytes
        .try_into()
        .map_err(|_| "Ed25519 private key must be 32 bytes")?;
    let signing_key = SigningKey::from_bytes(&seed);
    let signature = signing_key.sign(message);
    Ok(encode_base64(&signature.to_bytes()))
}

/// Checks if the public key is a valid ED25519 base64 key.
/// Not perfect - only checks byte length and parses base64.
pub fn verify_public_key(public_key: &str) -> AtomicResult<()> {
    let pubkey_bin = decode_base64(public_key)
        .map_err(|e| format!("Invalid public key. Not valid Base64. {}", e))?;
    if pubkey_bin.len() != 32 {
        return Err(format!(
            "Invalid public key, should be 32 bytes long instead of {}. Key: {}",
            pubkey_bin.len(),
            public_key
        )
        .into());
    }
    Ok(())
}

/// Migrates a legacy agent subject to `did:ad:agent:{pubkey}`. Returns the
/// input unchanged if it doesn't match a legacy pattern.
///
/// Two legacy spellings exist, and both must be handled:
///
///   - `https://server/agents/{pubkey}` — how a pre-DID server addressed its
///     agents over HTTP, and how they appear in an un-migrated store.
///   - `internal:/agents/{pubkey}` — the same subject *after* a store
///     migration localizes it. `/agents/` is not part of the shared
///     vocabulary carve-out, so migrating a pre-DID store rewrites every
///     agent reference into this form.
///
/// The second case is the one that matters for rights. A returning user signs
/// in and becomes `did:ad:agent:{pubkey}`, but every `read`/`write`/`append`
/// grant naming them still says `internal:/agents/{pubkey}`. Those are
/// compared by string equality, so without this they never match, the rights
/// walk ascends to the parent and fails closed — the user silently loses
/// access to their own resources while public reads keep working.
///
/// The pubkey is standard base64 and therefore contains `/` and `+` (verified
/// against production data: the subject suffix is the `publicKey` property
/// verbatim). So the remainder after `agents/` is taken whole — splitting on
/// `/` would truncate roughly half of all keys.
pub fn migrate_legacy_agent_subject(subject: &str) -> String {
    // `internal:/agents/{pubkey}` and the tenant form `internal:sub:/agents/…`.
    // An agent is identified by its key globally, so the same key under a
    // subdomain is the same agent and maps to the same DID.
    if let Some(rest) = subject.strip_prefix("internal:") {
        let path = match rest.find(":/") {
            // `internal:sub:/agents/…` — skip past the subdomain.
            Some(pos) => &rest[pos + 1..],
            None => rest,
        };
        if let Some(pubkey) = path.strip_prefix("/agents/") {
            if !pubkey.is_empty() {
                return crate::identifiers::agent_subject(pubkey);
            }
        }
        return subject.to_string();
    }

    if let Some(pubkey) = subject
        .strip_prefix("http://")
        .or_else(|| subject.strip_prefix("https://"))
        .and_then(|s| s.split_once('/'))
        .and_then(|(_, path)| path.strip_prefix("agents/"))
    {
        if !pubkey.is_empty() {
            return crate::identifiers::agent_subject(pubkey);
        }
    }
    subject.to_string()
}

/// The public key an agent subject names, in one spelling: `atomic:agent:K`,
/// `did:ad:agent:K` and the legacy `https://host/agents/K` /
/// `internal:/agents/K` all give the same key, as do the standard and the
/// URL-safe base64 alphabet (with or without padding). `None` when the
/// subject names no agent.
pub fn agent_key(subject: &str) -> Option<String> {
    let migrated = migrate_legacy_agent_subject(subject.trim().trim_end_matches('/'));
    let key = crate::identifiers::agent_public_key(&migrated)?;
    let key: String = key
        .trim_end_matches('=')
        .chars()
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    (!key.is_empty()).then_some(key)
}

/// Whether two subjects name the same agent, whatever their spelling (see
/// [`agent_key`]). Subjects that name no agent compare as strings.
pub fn same_agent(a: &str, b: &str) -> bool {
    match (agent_key(a), agent_key(b)) {
        (Some(a), Some(b)) => a == b,
        (None, None) => a == b,
        _ => false,
    }
}

/// The public key a legacy HTTP agent subject (`https://host/agents/{pubkey}`
/// or `internal:/agents/{pubkey}`) names, or `None` for any other subject.
///
/// Every rights check treats such a subject as `did:ad:agent:{pubkey}` (see
/// [`migrate_legacy_agent_subject`]), so the key in the path IS the identity
/// being claimed. Authentication and signature checks must therefore bind that
/// key to the key that actually signed, rather than trust whatever `publicKey`
/// a stored (or, worse, fetched) resource at that URL happens to carry.
pub fn legacy_agent_pubkey(subject: &str) -> Option<String> {
    let migrated = migrate_legacy_agent_subject(subject);
    if migrated == subject {
        return None;
    }
    crate::identifiers::agent_public_key(&migrated).map(|k| k.to_string())
}

impl From<Agent> for ForAgent {
    fn from(agent: Agent) -> Self {
        ForAgent::AgentSubject(agent.subject)
    }
}

impl<'a> From<&'a Agent> for ForAgent {
    fn from(agent: &'a Agent) -> Self {
        ForAgent::AgentSubject(agent.subject.clone())
    }
}

#[cfg(test)]
mod test {
    #[cfg(test)]
    use super::*;

    /// `{:?}` on an Agent must never print the private key: agents end up in
    /// log lines and error messages.
    #[test]
    fn debug_output_redacts_the_private_key() {
        // A fresh key rather than a fixture: a literal here is exactly what
        // secret scanners (rightly) flag.
        let agent = Agent::new(Some("me")).unwrap();
        let private_key = agent
            .private_key
            .clone()
            .expect("a new agent has a private key");
        let debug = format!("{agent:?}");
        assert!(!debug.contains(&private_key), "{debug}");
        assert!(debug.contains("[redacted]"), "{debug}");
        assert!(debug.contains(&agent.public_key), "{debug}");
    }

    #[test]
    fn keypair() {
        let pair = generate_keypair().unwrap();
        let regenerated_pair = generate_public_key(&pair.private);
        assert_eq!(pair.public, regenerated_pair.public);
    }

    #[test]
    fn generate_from_private_key() {
        let private_key = "CapMWIhFUT+w7ANv9oCPqrHrwZpkP2JhzF9JnyT6WcI="; // ggignore

        // base64url (URL_SAFE_NO_PAD): DID subjects must be URL-safe, so
        // `encode_base64` emits this form (was standard base64 before the switch).
        let public_key = "7LsjMW5gOfDdJzK_atgjQ1t20J_rw8MjVg6xwqm-h8U";
        let regenerated_pair = generate_public_key(private_key);
        assert_eq!(public_key, regenerated_pair.public);
    }

    #[test]
    fn verifies_public_keys() {
        let valid_public_key = "7LsjMW5gOfDdJzK/atgjQ1t20J/rw8MjVg6xwqm+h8U=";
        let invalid_length = "7LsjMW5gOfDdJzK/atgjQ1t20J/rw8MjVg6xwm+h8U";
        let invalid_char = "7LsjMW5gOfDdJzK/atgjQ1t20^/rw8MjVg6xwqm+h8U=";
        verify_public_key(valid_public_key).unwrap();
        verify_public_key(invalid_length).unwrap_err();
        verify_public_key(invalid_char).unwrap_err();
    }

    /// What a secret looks like after a mail app, a notes app or a chat has
    /// carried it to a tablet: wrapped lines, quotes, stray spaces, CRLF,
    /// zero-width characters, the URL-safe alphabet without padding, or the
    /// decoded JSON. Each must sign in as the same agent.
    #[test]
    fn from_secret_accepts_a_pasted_secret_as_it_arrives() {
        let agent = Agent::new(Some("me")).unwrap();
        let secret = agent.build_secret().unwrap();
        let json = String::from_utf8(decode_base64(&secret).unwrap()).unwrap();
        let standard = general_purpose::STANDARD.encode(json.as_bytes());
        let url_safe = general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes());
        let wrapped = |s: &str, sep: &str| {
            s.as_bytes()
                .chunks(20)
                .map(|c| std::str::from_utf8(c).unwrap())
                .collect::<Vec<_>>()
                .join(sep)
        };

        let variants = [
            secret.clone(),
            format!("  {secret}\n"),
            wrapped(&secret, "\n"),
            wrapped(&standard, "\r\n"),
            wrapped(&url_safe, " "),
            format!("\"{}\"", wrapped(&secret, "\n")),
            format!("'{secret}'"),
            format!("“{secret}”"),
            format!("`{secret}`"),
            format!("\u{FEFF}{}\u{200B}", wrapped(&secret, "\u{200B}")),
            standard.trim_end_matches('=').to_string(),
            json.clone(),
            format!("\n{json}\n"),
        ];
        for (i, pasted) in variants.iter().enumerate() {
            let read = Agent::from_secret(pasted)
                .unwrap_or_else(|e| panic!("variant {i} ({pasted:?}) was refused: {e}"));
            assert_eq!(read.subject, agent.subject, "variant {i}");
            assert_eq!(read.private_key, agent.private_key, "variant {i}");
        }

        // Still refused: a cut-off secret, an agent ID, garbage.
        assert!(Agent::from_secret(&secret[..secret.len() / 2]).is_err());
        assert!(Agent::from_secret(&agent.subject.to_string()).is_err());
        assert!(Agent::from_secret("\"\"").is_err());
        assert!(Agent::from_secret("").is_err());
    }

    #[test]
    fn creates_from_secret() {
        let secret = "eyJjbGllbnQiOnt9LCJzdWJqZWN0IjoiaHR0cDovL2xvY2FsaG9zdDo5ODgzL2FnZW50cy9ScVB3cGdIditQSzdQbnovZFZhYjhobUhqWW52VEwxWXJsVmE2TDlHOVpnPSIsInByaXZhdGVLZXkiOiJTTXl4UmdGN1FoaUM3QzUwNnFYU1VLZkUrU0tBdENkTkZ1NVhlVGp6YWRBPSIsInB1YmxpY0tleSI6IlJxUHdwZ0h2K1BLN1Buei9kVmFiOGhtSGpZbnZUTDFZcmxWYTZMOUc5Wmc9In0=";
        let agent = Agent::from_secret(secret).unwrap();
        assert_eq!(
            agent.private_key.unwrap(),
            "SMyxRgF7QhiC7C506qXSUKfE+SKAtCdNFu5XeTjzadA="
        );
        // Legacy HTTP subject is automatically migrated to did:ad:agent:
        assert_eq!(
            agent.subject,
            "atomic:agent:RqPwpgHv+PK7Pnz/dVab8hmHjYnvTL1YrlVa6L9G9Zg="
        );
    }

    #[test]
    fn a_damaged_secret_is_an_error_not_a_panic() {
        use base64::Engine;
        let b64 = |json: &str| base64::engine::general_purpose::STANDARD.encode(json);
        // Private key cut short.
        let short = b64(r#"{"privateKey":"SMyxRgF7QhiC7C506qXSUKfE","subject":"did:ad:agent:x"}"#);
        let e = Agent::from_secret(&short).unwrap_err().to_string();
        assert!(e.contains("Invalid secret"), "{e}");
        // Not JSON at all.
        let e = Agent::from_secret(&b64("hello")).unwrap_err().to_string();
        assert!(e.contains("Invalid secret"), "{e}");
        // Not base64.
        assert!(Agent::from_secret("not a secret!").is_err());
    }

    /// Builds, encodes and pastes a secret for a key as a case in
    /// `agent_secret_vectors.json` says. The file holds only this recipe:
    /// committing encoded secrets is what secret scanners (rightly) flag.
    fn secret_from_recipe(pair: &Pair, case: &serde_json::Value) -> String {
        let recipe = &case["secret"];
        let private_key = match recipe["privateKey"].as_str().unwrap() {
            "urlSafe" => pair.private.clone(),
            "standardPadded" => {
                general_purpose::STANDARD.encode(decode_base64(&pair.private).unwrap())
            }
            other => panic!("unknown privateKey spelling {other}"),
        };
        let subject = match recipe["subject"].as_str().unwrap() {
            "did" => format!("did:ad:agent:{}", pair.public),
            "atomic" => format!("atomic:agent:{}", pair.public),
            "http" => format!("http://localhost:9883/agents/{}", pair.public),
            other => panic!("unknown subject spelling {other}"),
        };
        let mut json = serde_json::json!({ "privateKey": private_key, "subject": subject });
        if let Some(drive) = recipe["initialDrive"].as_str() {
            json["initialDrive"] = drive.into();
        }
        let json = json.to_string();
        let mut secret = match case["encode"].as_str().unwrap() {
            "standardPadded" => general_purpose::STANDARD.encode(json.as_bytes()),
            "urlSafeUnpadded" => general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes()),
            other => panic!("unknown encoding {other}"),
        };
        let chunks = |s: &str| -> Vec<String> {
            s.chars()
                .collect::<Vec<_>>()
                .chunks(20)
                .map(|c| c.iter().collect())
                .collect()
        };
        for step in case["paste"].as_array().unwrap() {
            secret = match step.as_str().unwrap() {
                "surroundingWhitespace" => format!("  {secret}\n"),
                "wrapLF" => chunks(&secret).join("\n"),
                "wrapCRLF" => chunks(&secret).join("\r\n"),
                "quotes" => format!("\"{secret}\""),
                "zeroWidth" => format!("\u{FEFF}{}", chunks(&secret).join("\u{200B}")),
                "truncateHalf" => secret.chars().take(secret.chars().count() / 2).collect(),
                other => panic!("unknown paste step {other}"),
            };
        }
        secret
    }

    /// The secret vectors the browser parses too
    /// (`browser/lib/src/agent-secret-vectors.test.ts`). A secret made on one
    /// platform is pasted on another, so both must read every spelling to the
    /// same key, agent and drive: padded or not, URL-safe or standard
    /// alphabet, `did:ad:agent` or `atomic:agent`, legacy http subjects,
    /// wrapped lines, quotes, zero-width characters. The key is generated
    /// here; the file holds only the recipe.
    #[test]
    fn shared_secret_vectors_parse_like_the_browser() {
        let json = include_str!("../../browser/lib/src/agent_secret_vectors.json");
        let vectors: serde_json::Value = serde_json::from_str(json).unwrap();
        let canonical = |s: &str| s.replacen("atomic:", "did:ad:", 1);
        let cases = vectors["cases"].as_array().unwrap();
        assert!(cases.len() >= 11);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let pair = generate_keypair().unwrap();
            let secret = secret_from_recipe(&pair, case);
            if case["expectUrlSafeChars"].as_bool() == Some(true) {
                assert!(
                    secret.contains(['-', '_']),
                    "{name}: the recipe no longer yields - or _"
                );
            }
            let agent = Agent::from_secret(&secret).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert_eq!(agent.public_key, pair.public, "{name}");
            assert_eq!(
                canonical(&agent.subject.to_string()),
                format!("did:ad:agent:{}", pair.public),
                "{name}"
            );
            assert_eq!(
                agent.initial_drive.as_ref().map(|d| d.to_string()),
                case["secret"]["initialDrive"].as_str().map(String::from),
                "{name}"
            );
        }
        let invalid = vectors["invalid"].as_array().unwrap();
        assert!(invalid.len() >= 3);
        for case in invalid {
            let name = case["name"].as_str().unwrap();
            let pair = generate_keypair().unwrap();
            let secret = match case["make"].as_str() {
                Some("literal") => case["literal"].as_str().unwrap().to_string(),
                Some("privateKey31Bytes") => {
                    let short = Pair {
                        private: encode_base64(&decode_base64(&pair.private).unwrap()[..31]),
                        public: pair.public.clone(),
                    };
                    let recipe = serde_json::json!({
                        "secret": { "privateKey": "urlSafe", "subject": "did" },
                        "encode": "standardPadded",
                        "paste": [],
                    });
                    secret_from_recipe(&short, &recipe)
                }
                None => secret_from_recipe(&pair, case),
                Some(other) => panic!("unknown invalid maker {other}"),
            };
            assert!(
                Agent::from_secret(&secret).is_err(),
                "{name} must be refused"
            );
        }
    }

    #[test]
    fn reads_the_web_apps_initial_drive_spelling() {
        use base64::Engine;
        let json = r#"{"privateKey":"SMyxRgF7QhiC7C506qXSUKfE+SKAtCdNFu5XeTjzadA=","subject":"did:ad:agent:RqPwpgHv+PK7Pnz/dVab8hmHjYnvTL1YrlVa6L9G9Zg=","initialDrive":"did:ad:drive1"}"#;
        let secret = base64::engine::general_purpose::STANDARD.encode(json);
        let agent = Agent::from_secret(&format!("  {secret}\n")).unwrap();
        assert_eq!(agent.initial_drive.unwrap().to_string(), "did:ad:drive1");
    }

    #[test]
    fn can_build_secret() {
        let og_secret = "eyJwcml2YXRlS2V5IjoiU015eFJnRjdRaGlDN0M1MDZxWFNVS2ZFK1NLQXRDZE5GdTVYZVRqemFkQT0iLCJzdWJqZWN0IjoiaHR0cDovL2xvY2FsaG9zdDo5ODgzL2FnZW50cy9ScVB3cGdIditQSzdQbnovZFZhYjhobUhqWW52VEwxWXJsVmE2TDlHOVpnPSJ9";
        let agent = Agent::from_secret(og_secret).unwrap();
        // Legacy HTTP subject should be migrated to did:ad:agent:
        assert_eq!(
            agent.subject.to_string(),
            "atomic:agent:RqPwpgHv+PK7Pnz/dVab8hmHjYnvTL1YrlVa6L9G9Zg="
        );
        let secret = agent.build_secret().unwrap();
        let agent2 = Agent::from_secret(&secret).unwrap();
        assert_eq!(agent2.subject, agent.subject);
    }

    #[test]
    fn migrate_legacy_agent_subject_works() {
        assert_eq!(
            migrate_legacy_agent_subject(
                "http://localhost:9883/agents/RqPwpgHv+PK7Pnz/dVab8hmHjYnvTL1YrlVa6L9G9Zg="
            ),
            "atomic:agent:RqPwpgHv+PK7Pnz/dVab8hmHjYnvTL1YrlVa6L9G9Zg="
        );
        assert_eq!(
            migrate_legacy_agent_subject("did:ad:agent:somepubkey"),
            "did:ad:agent:somepubkey"
        );
        assert_eq!(
            migrate_legacy_agent_subject("https://example.com/agents/pubkey123"),
            "atomic:agent:pubkey123"
        );
    }

    /// Migrating a pre-DID store localizes `https://server/agents/{pubkey}`
    /// into `internal:/agents/{pubkey}` — `/agents/` is not part of the shared
    /// vocabulary carve-out. Production holds 15,323 grants in exactly this
    /// form across 10,429 identities, so if this spelling isn't translated
    /// every one of those users loses their explicit rights.
    #[test]
    fn migrates_internal_agent_subjects_from_a_migrated_store() {
        assert_eq!(
            migrate_legacy_agent_subject("internal:/agents/pubkey123"),
            "atomic:agent:pubkey123"
        );
        // Tenant drives address agents under a subdomain. An agent is its key,
        // globally, so the same key is the same agent.
        assert_eq!(
            migrate_legacy_agent_subject("internal:tenant:/agents/pubkey123"),
            "atomic:agent:pubkey123"
        );
    }

    /// The pubkey is standard base64 — it contains `/`, `+` and trailing `=`.
    /// Verified against production: an agent's subject suffix is its
    /// `publicKey` property verbatim. Splitting on `/` would truncate the key
    /// for roughly half of all agents and silently produce a DID that belongs
    /// to nobody.
    #[test]
    fn preserves_base64_pubkeys_containing_slashes() {
        let key = "+/UHiCrMCWr7O5waaKRPJ5Pq90T8ncocNkH0kYihCFM=";

        assert_eq!(
            migrate_legacy_agent_subject(&format!("internal:/agents/{key}")),
            crate::identifiers::agent_subject(key)
        );
        assert_eq!(
            migrate_legacy_agent_subject(&format!("https://atomicdata.dev/agents/{key}")),
            crate::identifiers::agent_subject(key)
        );
        // Both legacy spellings of one identity must land on the same DID,
        // which is the whole point: grants and sign-in have to agree.
        assert_eq!(
            migrate_legacy_agent_subject(&format!("internal:/agents/{key}")),
            migrate_legacy_agent_subject(&format!("https://atomicdata.dev/agents/{key}")),
        );
    }

    /// Only `/agents/` is an identity. Everything else keeps its own subject —
    /// collapsing an unrelated resource onto a DID would be a rights bug in
    /// the dangerous direction.
    #[test]
    fn leaves_non_agent_subjects_alone() {
        for subject in [
            "internal:/",
            "internal:/01jd9n5hc9dpwm8ygf2vh3mprf",
            "internal:/agents",
            "internal:/agents/",
            "internal:/documents/agents/notakey",
            "https://atomicdata.dev/agents/publicAgent/extra/path",
            "did:ad:drive:abc",
            "",
        ] {
            let out = migrate_legacy_agent_subject(subject);
            assert!(
                out == subject
                    || !crate::identifiers::is_agent_id(&out)
                    || subject.contains("/agents/"),
                "{subject} was rewritten to {out}"
            );
        }
        assert_eq!(
            migrate_legacy_agent_subject("internal:/agents"),
            "internal:/agents"
        );
        assert_eq!(
            migrate_legacy_agent_subject("internal:/agents/"),
            "internal:/agents/"
        );
        assert_eq!(migrate_legacy_agent_subject("internal:/"), "internal:/");
    }
}
