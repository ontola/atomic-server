use super::{make::*, *};
use crate::agents::Agent;

const VECTORS: &str = include_str!("vectors.json");

/// Logs by fixed keys, so that another implementation can check that it reads
/// the same. The keys are for this file only.
#[derive(serde::Serialize, serde::Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    note: String,
    /// Hex. What the recovery code would stand for.
    root: String,
    /// Hex. The first private key, which `day_one` in the seal holds.
    day_one_private_key: String,
    agent: String,
    /// The keys after 0, 1 and 2 replacements, in hex.
    keys: Vec<String>,
    /// The log after 2 replacements, one record each, in hex. The logs before
    /// are its beginnings.
    records: Vec<String>,
    /// A v3 genesis certificate by the last key, in hex.
    genesis_v3: String,
}

fn fixed_owner() -> Owner {
    let key = crate::agents::encode_base64(&[7; 32]);
    Owner::with_root(Agent::new_from_private_key(None, &key).unwrap(), [42; 32])
}

fn vectors() -> Vectors {
    let owner = fixed_owner();
    let log = owner.log(2);
    Vectors {
        note: "Experimental: the format is not final. See docs/src/agents.md.".into(),
        root: hex::encode([42; 32]),
        day_one_private_key: hex::encode([7; 32]),
        agent: owner.day_one.subject.to_string(),
        keys: AgentLog::verify(&log)
            .unwrap()
            .keys()
            .unwrap()
            .iter()
            .map(hex::encode)
            .collect(),
        records: split(&log).unwrap().known.iter().map(hex::encode).collect(),
        genesis_v3: hex::encode(v3_cert(&owner.agent(2), &owner.id())),
    }
}

#[test]
fn vectors_are_what_this_version_makes_and_reads() {
    let fixed: Vectors = serde_json::from_str(VECTORS).unwrap();
    assert_eq!(fixed, vectors());

    let agent = agent_id(&fixed.agent).unwrap();
    for n in 0..fixed.records.len() {
        let log = AgentLog::verify(&hex::decode(fixed.records[..=n].concat()).unwrap()).unwrap();
        assert_eq!(log.agent().unwrap(), agent);
        assert_eq!(hex::encode(log.current_key().unwrap()), fixed.keys[n]);
    }
}

#[test]
fn reads_the_fixed_certificate() {
    let fixed: Vectors = serde_json::from_str(VECTORS).unwrap();
    let bytes = hex::decode(&fixed.genesis_v3).unwrap();
    let (cert, agent) = crate::genesis::GenesisCert::decode_with_agent(&bytes).unwrap();
    assert_eq!(hex::encode(cert.signer_pubkey), fixed.keys[2]);
    assert_eq!(hex::encode(agent), fixed.keys[0]);
    assert_eq!(cert.created_at, 1_234_567);
    assert_eq!(cert.drive, "atomic:drive");
}

/// Run with `--ignored` after a deliberate change of the format.
#[test]
#[ignore]
fn write_vectors() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/agent_log/vectors.json");
    let json = serde_json::to_string_pretty(&vectors()).unwrap();
    std::fs::write(path, json + "\n").unwrap();
}

/// Why a log is refused.
fn refusal(log: &[u8]) -> String {
    AgentLog::verify(log).unwrap_err().to_string()
}

#[test]
fn follows_the_keys() {
    let owner = Owner::new();
    for n in [0, 1, 3] {
        let log = AgentLog::verify(&owner.log(n)).unwrap();
        let expected = match n {
            0 => owner.id(),
            _ => owner.keys(n).ed25519.verifying_key().to_bytes(),
        };
        assert_eq!(log.current_key().unwrap(), expected);
        assert_eq!(log.keys().unwrap().len(), n + 1);
        assert_eq!(log.keys().unwrap()[0], owner.id());
    }
    assert_eq!(owner.log(0).len(), SEAL_LEN);
    assert_eq!(owner.log(1).len(), SEAL_LEN + ROTATION_LEN);
    // Another device with the same code writes the same bytes.
    assert_eq!(owner.log(2), owner.log(2));
}

#[test]
fn refuses_other_keys_than_promised() {
    let (owner, thief) = (Owner::new(), Owner::new());
    let mut log = owner.log(0);
    log.extend(rotation(&log, &thief.keys(1), [0; 32]));
    assert!(refusal(&log).contains("promised"));
}

#[test]
fn refuses_a_second_seal() {
    let owner = Owner::new();
    let again = Owner::of(owner.day_one.clone());
    let log = [owner.log(0), again.log(0)].concat();
    assert!(refusal(&log).contains("one seal"));
}

#[test]
fn refuses_a_log_with_a_record_left_out() {
    let owner = Owner::new();
    let log = owner.log(2);
    let (seal, second) = (&log[..SEAL_LEN], &log[SEAL_LEN + ROTATION_LEN..]);
    assert!(refusal(&[seal, second].concat()).contains("does not follow"));
    assert!(refusal(&log[SEAL_LEN..]).contains("starts with a seal"));
}

/// Somebody computed the new Ed25519 key, but cannot make the other signature.
#[test]
fn refuses_a_rotation_with_only_the_ed25519_key() {
    let owner = Owner::new();
    let mut keys = owner.keys(1);
    let next = Owner::new().keys(2).commitment();
    let good = rotation(&owner.log(0), &keys, next);
    keys.ml_dsa = Owner::new().keys(1).ml_dsa;
    let other = rotation(&owner.log(0), &keys, next);

    let forged = [&good[..ROTATION_LEN - ML_DSA_SIGNATURE_LEN], {
        &other[ROTATION_LEN - ML_DSA_SIGNATURE_LEN..]
    }]
    .concat();
    assert!(AgentLog::verify(&[owner.log(0), good].concat()).is_ok());
    assert!(refusal(&[owner.log(0), forged].concat()).contains("ML-DSA"));
}

#[test]
fn refuses_any_changed_part() {
    let log = Owner::new().log(1);
    let rotation = SEAL_LEN;
    for at in [
        1,                                 // agent
        33,                                // next
        65,                                // day_one
        SEAL_BODY_LEN,                     // signature of the seal
        rotation + 1,                      // prev
        rotation + 33,                     // Ed25519 key
        rotation + 65,                     // ML-DSA key
        rotation + ROTATION_BODY_LEN - 1,  // next
        rotation + ROTATION_BODY_LEN,      // Ed25519 signature
        rotation + ROTATION_BODY_LEN + 64, // ML-DSA signature
        rotation + ROTATION_LEN - 1,       // its last byte
    ] {
        let mut changed = log.clone();
        changed[at] ^= 1;
        assert!(AgentLog::verify(&changed).is_err(), "byte {at}");
    }
}

#[test]
fn refuses_what_is_cut_off_or_too_long() {
    let log = Owner::new().log(1);
    for len in [0, 1, SEAL_LEN - 1, SEAL_LEN + 1, log.len() - 1] {
        assert!(AgentLog::verify(&log[..len]).is_err(), "{len} bytes");
        assert!(claimed_agent(&log[..len]).is_err(), "{len} bytes");
    }
    let full = Owner::new().log(MAX_ROTATIONS);
    assert_eq!(full.len(), MAX_LOG_LEN);
    assert!(AgentLog::verify(&full).is_ok());
    assert!(refusal(&[full, vec![ROTATION]].concat()).contains("too long"));
}

#[test]
fn refuses_a_record_of_an_unknown_type() {
    let owner = Owner::new();
    let log = [owner.log(1), vec![0x03, 1, 2]].concat();
    assert!(refusal(&log).contains("cannot read"));
    let held = AgentLog::verify(&owner.log(0)).unwrap();
    assert!(held.merge(&log).is_err());
    assert!(AgentLog::from_store(log).unwrap().current_key().is_err());
}

#[test]
fn a_signature_for_something_else_is_no_record() {
    let owner = Owner::new();
    let mut log = owner.log(0);
    use ed25519_dalek::Signer;
    let bare = owner.day_one_key().sign(&log[..SEAL_BODY_LEN]);
    log[SEAL_BODY_LEN..].copy_from_slice(&bare.to_bytes());
    assert!(refusal(&log).contains("Ed25519"));
}

#[test]
fn merging_only_extends() {
    let owner = Owner::new();
    let held = AgentLog::verify(&owner.log(1)).unwrap();
    for n in [0, 1] {
        assert_eq!(held.merge(&owner.log(n)).unwrap(), Merge::Unchanged);
    }
    let Merge::Extended(log) = held.merge(&owner.log(3)).unwrap() else {
        panic!("a longer log extends");
    };
    assert_eq!(log.as_bytes(), owner.log(3));

    // A bad record after a good one adds nothing.
    let mut bad = owner.log(3);
    *bad.last_mut().unwrap() ^= 1;
    assert!(held.merge(&bad).is_err());

    assert!(held.merge(&Owner::new().log(1)).is_err(), "another agent");
}

#[test]
fn a_log_that_disagrees_is_a_conflict() {
    let owner = Owner::new();
    let thief = Owner::of(owner.day_one.clone());
    let held = AgentLog::verify(&owner.log(1)).unwrap();
    for n in [0, 2] {
        let other = AgentLog::verify(&thief.log(n)).unwrap();
        assert_eq!(held.merge(&thief.log(n)).unwrap(), Merge::Conflict(other));
    }
    let mut forged = thief.log(0);
    forged[SEAL_BODY_LEN] ^= 1;
    assert!(held.merge(&forged).is_err(), "not even a conflict");
}

#[test]
fn every_spelling_is_one_agent() {
    use base64::{engine::general_purpose, Engine};
    // A key whose base64 differs between the two alphabets.
    let key = [0xfb; 32];
    let url_safe = general_purpose::URL_SAFE_NO_PAD.encode(key);
    let standard = general_purpose::STANDARD.encode(key);
    assert_ne!(url_safe, standard.trim_end_matches('='));
    for spelling in [
        format!("atomic:agent:{url_safe}"),
        format!("atomic:agent:{standard}"),
        format!("did:ad:agent:{url_safe}"),
        format!("did:ad:agent:{}", standard.trim_end_matches('=')),
        format!("https://example.com/agents/{standard}"),
        format!("https://example.com/agents/{url_safe}"),
    ] {
        assert_eq!(agent_id(&spelling), Some(key), "{spelling}");
    }
    for other in [
        "",
        "atomic:agent:",
        "atomic:agent:AAAA",
        "https://a.b/agents/joep",
    ] {
        assert_eq!(agent_id(other), None, "{other}");
    }
}

/// The in-memory store keeps no logs, so the key in the id is the key.
#[tokio::test]
async fn without_a_log_the_id_is_the_key() {
    let store = crate::Store::init().await.unwrap();
    let (agent, other) = (Agent::new(None).unwrap(), Agent::new(None).unwrap());
    let id = agent_id(agent.subject.as_str()).unwrap();
    assert_eq!(current_key(&store, &id).unwrap(), id);
    assert_eq!(known_key(&store, &id, &id).unwrap(), Some(KeyAge::Current));
    let subject = agent.subject.as_str();
    assert!(check_current(&store, subject, &agent.public_key).unwrap());
    assert!(check_current(&store, subject, &other.public_key).is_err());
}

#[test]
fn the_code_gives_back_the_first_key() {
    use chacha20poly1305::{aead::Aead, ChaCha20Poly1305, KeyInit};
    let fixed: Vectors = serde_json::from_str(VECTORS).unwrap();
    let seal = hex::decode(&fixed.records[0]).unwrap();
    let root = hex::decode(&fixed.root).unwrap();
    let key = blake3::derive_key(
        "atomic-agent 2027 day-one key",
        &[&root, &seal[1..33]].concat(),
    );
    let day_one = ChaCha20Poly1305::new(&key.into())
        .decrypt(&Default::default(), &seal[65..SEAL_BODY_LEN])
        .unwrap();
    assert_eq!(hex::encode(day_one), fixed.day_one_private_key);
}
