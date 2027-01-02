#!/usr/bin/env bash
# Checks that the packaged `atomic_lib` compiles in a new project.
#
# Why: a published library does not bring our Cargo.lock, so a new project
# gets the newest versions that the manifests allow. atomic_lib 0.42.6 did not
# compile that way (cargo combined loro 1.18.0 with loro-internal 1.21.4),
# while every build with our lockfile was fine.
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo"

# The temporary project is outside the repo, where rust-toolchain.toml does not
# reach.
RUSTUP_TOOLCHAIN=$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)
export RUSTUP_TOOLCHAIN

metadata=$(cargo metadata --format-version 1 --no-deps --locked)
read -r version target < <(python3 -c '
import json, sys
data = json.load(sys.stdin)
version = next(p["version"] for p in data["packages"] if p["name"] == "atomic_lib")
print(version, data["target_directory"])
' <<<"$metadata")

cargo package -p atomic_lib --locked --no-verify --allow-dirty --quiet

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

tar -xzf "$target/package/atomic_lib-$version.crate" -C "$tmp"
rm -f "$tmp/atomic_lib-$version/Cargo.lock"

mkdir -p "$tmp/fresh/src"
cat > "$tmp/fresh/Cargo.toml" <<TOML
[package]
name = "fresh"
version = "0.0.0"
edition = "2021"
publish = false

[workspace]

[dependencies]
atomic_lib = { path = "../atomic_lib-$version", features = ["db", "iroh", "ws"] }
TOML
echo 'fn main() {}' > "$tmp/fresh/src/main.rs"

echo "checking atomic_lib $version in a new project without a lockfile"
cd "$tmp/fresh"
cargo check --target-dir "$tmp/target"
echo "atomic_lib $version compiles in a new project"
