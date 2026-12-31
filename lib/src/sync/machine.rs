//! Which computer this is: tells a data folder that was copied to another
//! computer from one that stayed where it was (see [`super::node_key`]).

/// A hash of the operating system's machine id. The id itself is never stored.
pub type Fingerprint = [u8; 32];

/// The fingerprint of this computer. Survives renaming it and reinstalling the
/// app. `None` where there is no id to read: always on Android and iOS, and
/// for example in a container without `/etc/machine-id`.
pub fn fingerprint() -> Option<Fingerprint> {
    fingerprint_of(&machine_id()?)
}

fn fingerprint_of(id: &str) -> Option<Fingerprint> {
    let id = id.trim().to_ascii_lowercase();
    let digits: Vec<char> = id.chars().filter(|c| *c != '-').collect();
    // Placeholders, such as `uninitialized` in an OS image or an all-zero or
    // all-f UUID in firmware, are the same on many computers.
    if digits.len() < 32
        || !digits.iter().all(char::is_ascii_hexdigit)
        || digits.iter().all(|c| *c == digits[0])
    {
        return None;
    }
    Some(blake3::derive_key(
        "atomicdata.dev 2026-12 machine fingerprint",
        id.as_bytes(),
    ))
}

#[cfg(target_os = "linux")]
fn machine_id() -> Option<String> {
    ["/etc/machine-id", "/var/lib/dbus/machine-id"]
        .iter()
        .find_map(|path| std::fs::read_to_string(path).ok())
}

/// The hardware UUID (`IOPlatformUUID`).
#[cfg(target_os = "macos")]
fn machine_id() -> Option<String> {
    #[repr(C)]
    struct Timespec {
        seconds: i64,
        nanoseconds: i64,
    }
    extern "C" {
        fn gethostuuid(id: *mut u8, wait: *const Timespec) -> i32;
    }
    let mut id = [0u8; 16];
    let wait = Timespec {
        seconds: 1,
        nanoseconds: 0,
    };
    // SAFETY: `gethostuuid` writes a 16 byte `uuid_t` to `id` and only reads
    // `wait`; both outlive the call.
    let failed = unsafe { gethostuuid(id.as_mut_ptr(), &wait) } != 0;
    (!failed).then(|| id.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(windows)]
fn machine_id() -> Option<String> {
    windows_registry::LOCAL_MACHINE
        .open(r"SOFTWARE\Microsoft\Cryptography")
        .and_then(|key| key.get_string("MachineGuid"))
        .ok()
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn machine_id() -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "4c4c4544-0042-3510-8054-b4c04f4a3632";

    #[test]
    fn a_machine_id_is_hashed_the_same_every_time() {
        let fingerprint = fingerprint_of(ID).unwrap();
        assert_eq!(fingerprint_of(&format!("{ID}\n")), Some(fingerprint));
        assert_eq!(fingerprint_of(&ID.to_uppercase()), Some(fingerprint));
        assert_ne!(fingerprint, *blake3::hash(ID.as_bytes()).as_bytes());
        assert_ne!(
            fingerprint_of("0123456789abcdef0123456789abcdef"),
            Some(fingerprint)
        );
    }

    #[test]
    fn a_placeholder_is_no_machine_id() {
        for id in [
            "",
            "\n",
            "uninitialized",
            "00000000-0000-0000-0000-000000000000",
            "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF",
        ] {
            assert_eq!(fingerprint_of(id), None, "{id:?}");
        }
    }
}
