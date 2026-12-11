//! Objects in parts: a checkpoint or a segment larger than one stored object.
//!
//! The control plane stores at most [`MAX_OBJECT_BYTES`] per object, and a
//! checkpoint holds the whole drive. A larger one is cut, after encoding, into
//! parts of [`PART_BYTES`] plaintext, each sealed on its own. The logical
//! object keeps its key, so ordering, coverage, retention and pulls keep
//! reasoning about one checkpoint or one segment: at that key sits a small
//! sealed **head** saying how many parts there are. Parts sit next to it:
//!
//! ```text
//! checkpoints/ckpt-000007.loro            head
//! checkpoints/ckpt-000007.image/000000    part 0
//! lanes/<device>/seg-000012.pack          head
//! lanes/<device>/seg-000012.part/000000   part 0
//! ```
//!
//! The head and the parts are sealed under envelope version 2
//! ([`envelope::PARTS_ENVELOPE_VERSION`]): the header and the cipher are the
//! version-1 ones, and the associated data also binds what the piece is. A
//! part binds the object's random id (from the head), its index and the part
//! count, so parts cannot be reordered, dropped, or mixed in from another
//! object or another upload of the same one. A reader that knows only version
//! 1 refuses both, so it never takes a head or a part for a pack.
//!
//! An object that fits in one stays one, sealed exactly as before.

use super::dek::DriveVaultKey;
use super::envelope::{self, EnvelopeHeader, ObjectKind, PARTS_ENVELOPE_VERSION};
use super::store::VaultObjectStore;
use crate::errors::AtomicResult;
use rand::RngCore;
use serde::{Deserialize, Serialize};

/// The control plane's ceiling for one stored object.
pub const MAX_OBJECT_BYTES: usize = 64 * 1024 * 1024;

/// Plaintext per part: half the ceiling, so a part is far from it and one
/// upload is a bounded amount of work.
pub const PART_BYTES: usize = 32 * 1024 * 1024;

/// Most parts this client cuts an object into: 1 GiB of sealed history. The
/// control plane says how many it takes (`max_object_parts` in `GET /state`);
/// the lower of the two applies.
pub const MAX_PARTS: u32 = 32;

/// What sealing adds to a piece: header (6) + nonce (24) + tag (16).
pub const SEAL_OVERHEAD: usize = 46;

/// Most parts a reader accepts from a head, so a damaged head cannot make it
/// loop. Above anything a writer produces.
const READ_MAX_PARTS: u32 = 4096;

const HEAD_BINDING: &[u8] = b"atomic-vault 2026 parts head";
const PART_BINDING: &[u8] = b"atomic-vault 2026 part";

/// How an export may store what it sealed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ObjectSplit {
    /// Largest object stored whole.
    pub max_object_bytes: usize,
    /// Plaintext per part when an object is cut.
    pub part_bytes: usize,
    /// Most parts. 0: never cut, store whole whatever the size, and leave the
    /// refusal to whoever uploads it (what every host did before parts).
    pub max_parts: u32,
}

impl ObjectSplit {
    /// One object, whatever its size.
    pub const WHOLE: Self = Self {
        max_object_bytes: usize::MAX,
        part_bytes: usize::MAX,
        max_parts: 0,
    };

    /// For a hosted vault whose control plane takes `max_parts` parts per
    /// object (0: it does not take parts).
    pub fn hosted(max_parts: u32) -> Self {
        if max_parts == 0 {
            return Self::WHOLE;
        }
        Self {
            max_object_bytes: MAX_OBJECT_BYTES,
            part_bytes: PART_BYTES,
            max_parts: max_parts.min(MAX_PARTS),
        }
    }
}

/// What a head says.
#[derive(Debug, Serialize, Deserialize)]
struct Head {
    /// Shape of this struct; 1.
    format: u8,
    parts: u32,
    /// Plaintext bytes over all parts.
    length: u64,
    /// Random per sealing, bound into every part.
    object: [u8; 16],
}

/// An object, sealed.
#[derive(Debug)]
pub enum Sealed {
    /// One object, sealed exactly as before parts existed.
    Whole(Vec<u8>),
    /// A head for the object's key, and `(key, sealed)` per part in order.
    Parts {
        head: Vec<u8>,
        parts: Vec<(String, Vec<u8>)>,
    },
    /// More parts than allowed. Nothing was sealed; `bytes` is what it would
    /// have taken.
    TooLarge { bytes: u64 },
}

impl Sealed {
    /// Every sealed byte: what the vault is charged.
    pub fn total_bytes(&self) -> u64 {
        match self {
            Sealed::Whole(bytes) => bytes.len() as u64,
            Sealed::Parts { head, parts } => {
                head.len() as u64 + parts.iter().map(|(_, p)| p.len() as u64).sum::<u64>()
            }
            Sealed::TooLarge { bytes } => *bytes,
        }
    }
}

fn part_binding(object: &[u8; 16], index: u32, total: u32) -> Vec<u8> {
    let mut out = PART_BINDING.to_vec();
    out.extend_from_slice(object);
    out.extend_from_slice(&index.to_be_bytes());
    out.extend_from_slice(&total.to_be_bytes());
    out
}

/// The key of part `index` of the object at `object_key`: `ckpt-<n>.image/`
/// for a checkpoint, `seg-<n>.part/` for a segment. `None` for any other key.
pub fn part_key(object_key: &str, index: u32) -> Option<String> {
    if object_key.contains("/checkpoints/ckpt-") {
        let base = object_key.strip_suffix(".loro")?;
        return Some(format!("{base}.image/{index:06}"));
    }
    if object_key.contains("/lanes/") {
        let base = object_key.strip_suffix(".pack")?;
        return Some(format!("{base}.part/{index:06}"));
    }
    None
}

/// The head a part key belongs to and the part's index, if it is a part key.
pub fn parse_part_key(object_key: &str) -> Option<(String, u32)> {
    let (base, index) = object_key.rsplit_once('/')?;
    if index.len() != 6 || !index.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let index: u32 = index.parse().ok()?;
    if base.contains("/checkpoints/ckpt-") {
        let head = base.strip_suffix(".image")?;
        return Some((format!("{head}.loro"), index));
    }
    if base.contains("/lanes/") {
        let head = base.strip_suffix(".part")?;
        return Some((format!("{head}.pack"), index));
    }
    None
}

/// Seal `plaintext` for `object_key`: whole when it fits in one object,
/// otherwise in parts.
pub fn seal_object(
    key: &DriveVaultKey,
    kind: ObjectKind,
    object_key: &str,
    plaintext: &[u8],
    split: ObjectSplit,
) -> AtomicResult<Sealed> {
    let whole = plaintext.len().saturating_add(SEAL_OVERHEAD);
    if split.max_parts == 0 || whole <= split.max_object_bytes {
        return Ok(Sealed::Whole(envelope::seal(key, kind, plaintext)?));
    }
    if split.part_bytes == 0
        || split.part_bytes.saturating_add(SEAL_OVERHEAD) > split.max_object_bytes
    {
        return Err("a vault part must fit in one object".into());
    }
    let count = plaintext.len().div_ceil(split.part_bytes);
    let mut object = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut object);
    let head = Head {
        format: 1,
        parts: u32::try_from(count).unwrap_or(u32::MAX),
        length: plaintext.len() as u64,
        object,
    };
    let head_plain = rmp_serde::to_vec_named(&head).map_err(|e| format!("vault head: {e}"))?;
    if count > split.max_parts as usize {
        let bytes = plaintext.len() + count * SEAL_OVERHEAD + head_plain.len() + SEAL_OVERHEAD;
        return Ok(Sealed::TooLarge {
            bytes: bytes as u64,
        });
    }
    let total = head.parts;
    let mut parts = Vec::with_capacity(count);
    for (index, chunk) in plaintext.chunks(split.part_bytes).enumerate() {
        let index = index as u32;
        let at = part_key(object_key, index)
            .ok_or_else(|| format!("{object_key} cannot be stored in parts"))?;
        let binding = part_binding(&object, index, total);
        parts.push((at, envelope::seal_bound(key, kind, chunk, &binding)?));
    }
    let head = envelope::seal_bound(key, kind, &head_plain, HEAD_BINDING)?;
    Ok(Sealed::Parts { head, parts })
}

/// Write a sealed object to `vault`: every part first, the head last, so a
/// store never holds a head whose parts are not there yet.
pub fn put_sealed(
    vault: &dyn VaultObjectStore,
    object_key: &str,
    sealed: &Sealed,
) -> AtomicResult<()> {
    match sealed {
        Sealed::Whole(bytes) => vault.put(object_key, bytes),
        Sealed::Parts { head, parts } => {
            for (at, bytes) in parts {
                vault.put(at, bytes)?;
            }
            vault.put(object_key, head)
        }
        Sealed::TooLarge { .. } => Err(format!("{object_key} is too large to store").into()),
    }
}

/// What [`open_stored`] found.
#[derive(Debug)]
pub enum Opened {
    Object(EnvelopeHeader, Vec<u8>),
    /// The head opened (so the key is right), and its parts do not add up:
    /// one is missing, out of place, from another object, or short.
    Incomplete(String),
}

/// Open the object stored at `object_key`, whose sealed bytes (or head) are
/// `sealed`. A head's parts are read from `vault`. Any part that is missing,
/// out of place, from another object or another upload, or short fails the
/// whole object: a reader never takes part of an object for all of it.
pub fn open_object(
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    object_key: &str,
    sealed: &[u8],
) -> AtomicResult<(EnvelopeHeader, Vec<u8>)> {
    match open_stored(key, vault, object_key, sealed)? {
        Opened::Object(header, plaintext) => Ok((header, plaintext)),
        Opened::Incomplete(why) => Err(why.into()),
    }
}

/// [`open_object`], telling an object that does not open (an error: a wrong
/// key, a damaged head) from one whose parts do not add up.
pub fn open_stored(
    key: &DriveVaultKey,
    vault: &dyn VaultObjectStore,
    object_key: &str,
    sealed: &[u8],
) -> AtomicResult<Opened> {
    let header = envelope::peek_header(sealed)?;
    if header.version != PARTS_ENVELOPE_VERSION {
        let (header, plaintext) = envelope::open(key, sealed)?;
        return Ok(Opened::Object(header, plaintext));
    }
    let (header, head_plain) = envelope::open_bound(key, sealed, HEAD_BINDING)?;
    let head: Head =
        rmp_serde::from_slice(&head_plain).map_err(|e| format!("vault head {object_key}: {e}"))?;
    if head.format != 1 || head.parts == 0 || head.parts > READ_MAX_PARTS {
        return Err(format!("vault head {object_key} is not one this build reads").into());
    }
    let mut out = Vec::new();
    for index in 0..head.parts {
        let Some(at) = part_key(object_key, index) else {
            return Err(format!("{object_key} cannot have parts").into());
        };
        let bytes = match vault.get(&at) {
            Ok(bytes) => bytes,
            Err(e) => {
                return Ok(Opened::Incomplete(format!(
                    "part {index} of {object_key} is missing ({e})"
                )))
            }
        };
        let binding = part_binding(&head.object, index, head.parts);
        let plain = match envelope::open_bound(key, &bytes, &binding) {
            Ok((part, plain)) if part.kind == header.kind => plain,
            _ => {
                return Ok(Opened::Incomplete(format!(
                    "part {index} of {object_key} does not belong to it"
                )))
            }
        };
        out.extend_from_slice(&plain);
        if out.len() as u64 > head.length {
            return Ok(Opened::Incomplete(format!(
                "{object_key} is longer than its head says"
            )));
        }
    }
    if out.len() as u64 != head.length {
        return Ok(Opened::Incomplete(format!(
            "{object_key} is shorter than its head says"
        )));
    }
    Ok(Opened::Object(header, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::dek::VAULT_KEY_LEN;
    use crate::vault::store::MemoryVaultStore;

    const CKPT: &str = "vault/p/checkpoints/ckpt-000003.loro";
    const SEG: &str = "vault/p/lanes/abc/seg-000012.pack";

    fn key() -> DriveVaultKey {
        DriveVaultKey::from_bytes([5u8; VAULT_KEY_LEN], 1)
    }

    fn small(max_parts: u32) -> ObjectSplit {
        ObjectSplit {
            max_object_bytes: 100,
            part_bytes: 40,
            max_parts,
        }
    }

    fn stored(sealed: &Sealed, at: &str) -> MemoryVaultStore {
        let vault = MemoryVaultStore::new();
        put_sealed(&vault, at, sealed).unwrap();
        vault
    }

    #[test]
    fn part_keys_round_trip_and_sort_next_to_their_head() {
        assert_eq!(
            part_key(CKPT, 2).unwrap(),
            "vault/p/checkpoints/ckpt-000003.image/000002"
        );
        assert_eq!(
            part_key(SEG, 0).unwrap(),
            "vault/p/lanes/abc/seg-000012.part/000000"
        );
        for head in [CKPT, SEG] {
            let part = part_key(head, 7).unwrap();
            assert_eq!(parse_part_key(&part), Some((head.to_string(), 7)));
            assert_eq!(parse_part_key(head), None);
        }
        assert_eq!(parse_part_key("vault/p/blobs/aa/000000"), None);
        assert_eq!(part_key("vault/p/blobs/aa/000000", 0), None);
        // A segment's parts sort after it and before the next segment.
        let next = "vault/p/lanes/abc/seg-000013.pack";
        assert!(SEG < part_key(SEG, 0).unwrap().as_str());
        assert!(part_key(SEG, 31).unwrap().as_str() < next);
    }

    /// Small objects are sealed exactly as they were before parts existed.
    #[test]
    fn an_object_that_fits_stays_whole() {
        let sealed = seal_object(&key(), ObjectKind::Pack, SEG, &[1; 54], small(8)).unwrap();
        let Sealed::Whole(bytes) = &sealed else {
            panic!("{sealed:?}")
        };
        assert_eq!(bytes[0], envelope::ENVELOPE_VERSION);
        assert_eq!(bytes.len(), 100);
        let opened = envelope::open(&key(), bytes).unwrap().1;
        assert_eq!(opened, vec![1; 54]);
    }

    #[test]
    fn a_large_object_round_trips_through_its_parts() {
        let plain: Vec<u8> = (0..=255u8).cycle().take(1000).collect();
        let sealed = seal_object(&key(), ObjectKind::Checkpoint, CKPT, &plain, small(32)).unwrap();
        let Sealed::Parts { head, parts } = &sealed else {
            panic!("{sealed:?}")
        };
        assert_eq!(parts.len(), 25);
        assert!(parts.iter().all(|(_, p)| p.len() <= 100));
        let vault = stored(&sealed, CKPT);
        let (header, opened) = open_object(&key(), &vault, CKPT, head).unwrap();
        assert_eq!(header.kind, ObjectKind::Checkpoint);
        assert_eq!(opened, plain);
        // A reader of version 1 alone refuses the head.
        assert!(envelope::open(&key(), head).is_err());
    }

    #[test]
    fn more_parts_than_allowed_is_too_large_and_seals_nothing() {
        let sealed = seal_object(&key(), ObjectKind::Pack, SEG, &[0; 1000], small(4)).unwrap();
        let Sealed::TooLarge { bytes } = sealed else {
            panic!("{sealed:?}")
        };
        assert!(bytes > 1000);
        // Without a part count, a host stores it whole and leaves the refusal
        // to the upload, as before.
        let whole = seal_object(&key(), ObjectKind::Pack, SEG, &[0; 1000], small(0)).unwrap();
        assert!(matches!(whole, Sealed::Whole(_)));
    }

    #[test]
    fn a_missing_swapped_or_foreign_part_fails_the_object() {
        let plain = vec![9u8; 200];
        let sealed = seal_object(&key(), ObjectKind::Pack, SEG, &plain, small(8)).unwrap();
        let Sealed::Parts { head, parts } = &sealed else {
            panic!()
        };
        // Missing.
        let vault = stored(&sealed, SEG);
        vault.remove(&parts[2].0).unwrap();
        assert!(open_object(&key(), &vault, SEG, head).is_err());
        // Swapped.
        let vault = stored(&sealed, SEG);
        vault.put(&parts[0].0, &parts[1].1).unwrap();
        vault.put(&parts[1].0, &parts[0].1).unwrap();
        assert!(open_object(&key(), &vault, SEG, head).is_err());
        // From another sealing of the same bytes (a retried upload).
        let other = seal_object(&key(), ObjectKind::Pack, SEG, &plain, small(8)).unwrap();
        let Sealed::Parts { parts: others, .. } = &other else {
            panic!()
        };
        let vault = stored(&sealed, SEG);
        vault.put(&parts[3].0, &others[3].1).unwrap();
        assert!(open_object(&key(), &vault, SEG, head).is_err());
        // Whole again.
        let vault = stored(&sealed, SEG);
        assert_eq!(open_object(&key(), &vault, SEG, head).unwrap().1, plain);
    }
}
