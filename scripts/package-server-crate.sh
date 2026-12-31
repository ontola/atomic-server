#!/usr/bin/env bash
# Prepares the frontend that the published `atomic-server` crate embeds, and
# checks that the .crate fits on crates.io.
#
#   scripts/package-server-crate.sh          stage, pack and check
#   scripts/package-server-crate.sh --pack   stage and pack, no size check
#
# Needs the frontend built first (`cd browser && pnpm install && pnpm run
# build`, which includes the WASM). It then:
#
# 1. stages server/assets_tmp from browser/data-browser/dist, form-app/dist and
#    the files build.rs shares with the browser, exactly what build.rs embeds in a checkout;
# 2. packs it into server/assets.tar.xz, the only form the crate ships
#    (server/Cargo.toml `include`; build.rs unpacks it into OUT_DIR);
# 3. runs `cargo package --no-verify` and fails when the .crate is over
#    MAX_CRATE_BYTES.
#
# Why: crates.io rejects a .crate over 10 MiB, and v0.41.4's atomic-server
# upload failed with a 413 after atomic_lib had already gone out. The gzip
# around a .crate compresses each file in a 32 KiB window; xz over the whole
# tar takes the frontend from ~11 MiB to ~7.5 MiB. MAX_CRATE_BYTES leaves
# headroom below the limit, so this fails a release before anything is
# published rather than at the upload.
set -euo pipefail

MAX_CRATE_BYTES=${MAX_CRATE_BYTES:-9961472} # 9.5 MiB; crates.io's limit is 10 MiB

repo=$(cd "$(dirname "$0")/.." && pwd)
server="$repo/server"
dist="$repo/browser/data-browser/dist"

test -f "$dist/index.html" || { echo "error: $dist/index.html is missing; build the frontend first" >&2; exit 1; }
test -f "$dist/wasm/atomic_wasm_bg.wasm" || { echo "error: $dist/wasm/atomic_wasm_bg.wasm is missing; the frontend build skipped the WASM" >&2; exit 1; }
# Without it the crate's build.rs writes a placeholder into its sources, which
# `cargo publish` refuses ("Source directory was modified by build.rs").
test -f "$repo/browser/form-app/dist/index.html" || { echo "error: browser/form-app/dist is missing" >&2; exit 1; }

rm -rf "$server/assets_tmp"
cp -r "$dist" "$server/assets_tmp"
cp -r "$repo/browser/form-app/dist" "$server/assets_tmp/form-assets"
# The crate has no browser/, so build.rs cannot copy these itself (SHARED_FILES).
app_page="$repo/browser/data-browser/src/chunks/AppPage"
cp "$app_page/viewClient.js" "$server/assets_tmp/view-client.js"
cp "$app_page/checkAnswers.js" "$server/assets_tmp/check-answers.js"
cp "$app_page/checkDriver.js" "$server/assets_tmp/check-driver.js"
cp "$app_page/appTrySteps.js" "$server/assets_tmp/app-try-steps.js"
cp "$app_page/checkForm.js" "$server/assets_tmp/check-form.js"
cp "$app_page/appGuide.md" "$server/assets_tmp/app-guide.md"
cp "$repo/browser/data-browser/src/chunks/Website/websiteGuide.md" "$server/assets_tmp/website-guide.md"
cp "$repo/browser/lib/src/plugin-schema-terms.json" "$server/assets_tmp/plugin-schema-terms.json"

# Left out of the archive:
# - `*.br`: build.rs writes these brotli siblings on release builds; it
#   writes them again from the unpacked copy.
# - KaTeX's `.woff` and `.ttf` fonts: katex.css lists every face as woff2
#   first, and a browser only fetches a later format when it cannot use woff2.
#   Every browser that runs the app (WASM, OPFS) can. Saves ~0.6 MiB.
(
  cd "$server"
  tar --create --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime='2000-01-01 00:00:00Z' \
    --exclude='*.br' \
    --exclude='assets_tmp/assets/KaTeX_*.woff' \
    --exclude='assets_tmp/assets/KaTeX_*.ttf' \
    assets_tmp | xz -9e -T1 > assets.tar.xz.tmp
  mv assets.tar.xz.tmp assets.tar.xz
)
echo "server/assets.tar.xz: $(stat -c %s "$server/assets.tar.xz") bytes ($(du -sm "$server/assets_tmp" | cut -f1) MiB unpacked)"

if [ "${1:-}" = "--pack" ]; then
  exit 0
fi

(cd "$server" && cargo package -p atomic_lib -p atomic-server --locked --no-verify --allow-dirty --quiet)
version=$(sed -n 's/^version = "\(.*\)"$/\1/p' "$server/Cargo.toml" | head -n1)
crate="$repo/target/package/atomic-server-$version.crate"
size=$(stat -c %s "$crate")
echo "atomic-server-$version.crate: $size bytes (max $MAX_CRATE_BYTES, crates.io limit 10485760)"
# The archive must be the frontend the crate gets, not an `assets_tmp/` copy.
if tar -tzf "$crate" | grep -q "^atomic-server-$version/assets_tmp/"; then
  echo "error: the .crate contains assets_tmp/; server/Cargo.toml should include only assets.tar.xz" >&2
  exit 1
fi
if [ "$size" -gt "$MAX_CRATE_BYTES" ]; then
  echo "::error::atomic-server-$version.crate is $size bytes, over $MAX_CRATE_BYTES. crates.io rejects anything over 10 MiB (10485760). The largest entries in the frontend archive:" >&2
  xz -dc "$server/assets.tar.xz" | tar -tv | sort -k3 -n -r | head -n 15 >&2
  exit 1
fi
