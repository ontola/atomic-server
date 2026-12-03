#!/usr/bin/env bash
# Test the published crate without changing its manifest or inheriting Atomic's
# workspace. Keep build outputs outside the temporary source so they are cached.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(cd -- "$here/../.." && pwd -P)"
vendor="$here/actix-http"
# Leaving the checkout must not silently switch to a user's default toolchain.
toolchain="$(sed -nE 's/^[[:space:]]*channel[[:space:]]*=[[:space:]]*"([^"]+)"[[:space:]]*$/\1/p' "$repo/rust-toolchain.toml")"
[[ -n "$toolchain" ]] || { echo 'Repository Rust toolchain is not specified.' >&2; exit 2; }
export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-$toolchain}"
target="${CARGO_TARGET_DIR:-$repo/target/actix-http-patch-tests}"
if [[ "$target" != /* ]]; then
  target="$(pwd -P)/$target"
fi
mkdir -p -- "$target"
target="$(cd -- "$target" && pwd -P)"
case "$target/" in
  "$vendor/"*) echo 'Actix test outputs must stay outside the vendor source.' >&2; exit 2 ;;
esac

scratch="$(mktemp -d "${TMPDIR:-/tmp}/atomic-actix-http.XXXXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
scratch="$(cd -- "$scratch" && pwd -P)"
case "$scratch/" in
  "$repo/"*) echo 'Actix test temporary source must be outside Atomic workspace.' >&2; exit 2 ;;
esac

mkdir -- "$scratch/crate"
# Ignore only old build output, never any published source or manifest.
tar -C "$vendor" --exclude='./target' -cf - . | tar -C "$scratch/crate" -xf -
cmp "$vendor/Cargo.toml" "$scratch/crate/Cargo.toml"
cmp "$vendor/Cargo.lock" "$scratch/crate/Cargo.lock"
cd -- "$scratch/crate"
CARGO_TARGET_DIR="$target" cargo test --locked --lib \
  --features http2,ws,compress-brotli,compress-gzip,compress-zstd,rustls-0_23 \
  h1::dispatcher::dispatcher_tests -- --test-threads=1
