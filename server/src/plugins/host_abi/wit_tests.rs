//! The host ABI's interface definition, `atomic-host/wit/host.wit`, must parse
//! and expose what the host and the guests are written against.

use wit_parser::Resolve;

fn resolve() -> (Resolve, wit_parser::PackageId) {
    let mut resolve = Resolve::new();
    let (package, _) = resolve
        .push_path(concat!(env!("CARGO_MANIFEST_DIR"), "/wit/atomic-host"))
        .expect("server/wit/atomic-host parses");
    (resolve, package)
}

#[test]
fn the_wit_parses_with_the_interfaces_and_worlds_the_host_implements() {
    let (resolve, package) = resolve();
    let package = &resolve.packages[package];
    assert_eq!(package.name.to_string(), "atomic:host@0.1.0");

    for interface in [
        "types", "store", "events", "net", "calls", "app", "context", "hooks",
    ] {
        assert!(
            package.interfaces.contains_key(interface),
            "missing interface {interface}"
        );
    }
    for world in ["sandboxed-app", "server-module"] {
        assert!(package.worlds.contains_key(world), "missing world {world}");
    }
}

/// `server/wit/` holds copies of `atomic-host/wit` and `plugin-runtime/wit`,
/// because `bindgen!` reads its WIT at compile time and `cargo publish` only
/// packages files inside the crate. The copies must match the sources, or the
/// server compiles against a different ABI than the guests.
#[test]
fn the_vendored_wit_matches_its_source() {
    let root = env!("CARGO_MANIFEST_DIR");
    for (vendored, source) in [
        ("wit/atomic-host/host.wit", "../atomic-host/wit/host.wit"),
        (
            "wit/plugin-runtime/plugin-runtime.wit",
            "../plugin-runtime/wit/plugin-runtime.wit",
        ),
    ] {
        let source_path = format!("{root}/{source}");
        // Unpacked from crates.io there is no source next to the crate.
        let Ok(source_text) = std::fs::read_to_string(&source_path) else {
            continue;
        };
        let vendored_text = std::fs::read_to_string(format!("{root}/{vendored}"))
            .unwrap_or_else(|e| panic!("read server/{vendored}: {e}"));
        assert_eq!(
            vendored_text, source_text,
            "server/{vendored} differs from {source}; copy it over: cp {source} server/{vendored}"
        );
    }
}
