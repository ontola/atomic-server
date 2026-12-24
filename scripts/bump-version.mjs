#!/usr/bin/env node
/**
 * Bumps the release version across every Rust crate and @tomic/* JS package
 * in lockstep, per CONTRIBUTING.md's "Releases, Versioning and Tagging".
 *
 * Usage:
 *   node scripts/bump-version.mjs <old-version> <new-version>
 *   node scripts/bump-version.mjs --check <version>
 *
 * `--check` verifies every site already declares <version> and exits non-zero
 * listing the ones that don't. Run it in CI and before tagging: a release
 * where one package.json lagged behind publishes a broken version pair to npm,
 * and nothing else in the pipeline compares these files to each other.
 *
 * Does NOT touch:
 * - Lockfiles (Cargo.lock, pnpm-lock.yaml) — regenerate separately:
 *     cargo update --workspace
 *     cargo update -p atomic_lib --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml
 *     cargo update -p atomic_lib --manifest-path packages/atomic_kotlin/rust/Cargo.toml
 *     cd browser && pnpm install --lockfile-only
 *   NOT `cargo metadata --no-deps`, which CONTRIBUTING.md used to recommend:
 *   it skips dependency resolution and so leaves the workspace members' own
 *   versions stale in Cargo.lock. Verified — it silently no-ops.
 * - CHANGELOG.md files — update those by hand.
 * - Historical version mentions in prose docs (e.g. docs/src/svelte.md,
 *   CONTRIBUTING.md's own examples) — those describe a specific past
 *   release, not a live pin, and bumping them would misstate history.
 * - The Flutter build number (the `+N` in flutter/pubspec.yaml). It must keep
 *   increasing in App Store Connect and Play, so it is raised by hand per
 *   upload.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const args = process.argv.slice(2);
const checkMode = args[0] === '--check';
const [oldVersion, newVersion] = checkMode ? [null, args[1]] : args;

if (checkMode ? !newVersion : !oldVersion || !newVersion) {
  console.error('Usage: node scripts/bump-version.mjs <old-version> <new-version>');
  console.error('       node scripts/bump-version.mjs --check <version>');
  process.exit(1);
}

// Rust crates: package version + any `atomic_lib` dependency version
// constraint, both written as the literal string `version = "<ver>"`.
const RUST_FILES = ['lib/Cargo.toml', 'cli/Cargo.toml', 'server/Cargo.toml', 'desktop/Cargo.toml'];

// JS packages: bump "version", and any "@tomic/*" dependency pinned to the
// old version (workspace:* deps are left alone, they don't carry a version).
const JS_PACKAGE_FILES = [
  'browser/package.json',
  'browser/lib/package.json',
  'browser/react/package.json',
  'browser/svelte/package.json',
  'browser/plugin/package.json',
  'browser/cli/package.json',
  'browser/create-template/package.json',
  'browser/data-browser/package.json',
  'browser/ui/package.json',
  'browser/utils/package.json',
  'browser/table/package.json',
  'browser/edit-mode/package.json',
  'browser/form-renderer/package.json',
  'browser/mcp/package.json',
  'browser/e2e/package.json',
];

// Scaffolded end-user app templates: these carry their OWN app version
// (unrelated to the atomic-server release), so only their "@tomic/*"
// dependency constraints get bumped — never the "version" field itself.
const TEMPLATE_PACKAGE_FILES = [
  'browser/create-template/templates/nextjs-site/package.json',
  'browser/create-template/templates/sveltekit-site/package.json',
];

// Plain "version" field, JSON, not an npm package.
const VERSION_ONLY_JSON_FILES = ['desktop/tauri.conf.json'];

// The Flutter app declares `version: x.y.z+build`. App stores accept only a
// numeric x.y.z (no `-beta.N`), so it follows the release version minus its
// pre-release suffix; the build number after `+` is left alone.
const FLUTTER_PUBSPEC = 'flutter/pubspec.yaml';
const FLUTTER_VERSION_RE = /^version:\s*([^+\s]+)/m;
const storeVersion = (version) => version.split('-')[0];

let changedFiles = 0;

/**
 * Every place a release version is declared, and how to read it back. Kept
 * beside the writers above so a new site cannot be added to one and forgotten
 * in the other -- which is the failure this check exists to catch.
 */
const DECLARED_VERSION_SITES = [
  ...RUST_FILES.map(f => ({ file: f, re: /^version = "([^"]+)"/m })),
  ...JS_PACKAGE_FILES.map(f => ({ file: f, re: /"version":\s*"([^"]+)"/ })),
  ...VERSION_ONLY_JSON_FILES.map(f => ({ file: f, re: /"version":\s*"([^"]+)"/ })),
  { file: FLUTTER_PUBSPEC, re: FLUTTER_VERSION_RE, expected: storeVersion },
];

function runCheck(expected) {
  const mismatches = [];

  for (const { file, re, expected: expectedFor = (v) => v } of DECLARED_VERSION_SITES) {
    const found = fs.readFileSync(path.join(ROOT, file), 'utf8').match(re)?.[1];
    const want = expectedFor(expected);

    if (found !== want) {
      mismatches.push(`  ${file}: ${found ?? '(no version field)'} (want ${want})`);
    }
  }

  // Templates carry their own app version, so only their @tomic/* constraints
  // are release-coupled.
  for (const file of TEMPLATE_PACKAGE_FILES) {
    const content = fs.readFileSync(path.join(ROOT, file), 'utf8');

    for (const [, dep, ver] of content.matchAll(/"(@tomic\/[a-z-]+)":\s*"\^?([^"]+)"/g)) {
      if (ver !== expected) mismatches.push(`  ${file}: ${dep} -> ${ver}`);
    }
  }

  // A published package missing from JS_PACKAGE_FILES keeps its old version
  // and goes to npm as `latest` (0.41.0 shipped form-renderer at beta.0 and
  // mcp at beta.7 that way).
  for (const dir of fs.readdirSync(path.join(ROOT, 'browser'))) {
    const file = `browser/${dir}/package.json`;
    if (!fs.existsSync(path.join(ROOT, file))) continue;
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    if (!pkg.private && !JS_PACKAGE_FILES.includes(file)) {
      mismatches.push(`  ${file}: published package not listed in JS_PACKAGE_FILES`);
    }
  }

  if (mismatches.length > 0) {
    console.error(`Expected every site to declare ${expected}, but:`);
    console.error(mismatches.join('\n'));
    process.exit(1);
  }

  console.log(`All ${DECLARED_VERSION_SITES.length} version sites agree on ${expected}.`);
  process.exit(0);
}

function replaceInFile(relPath, transform) {
  const absPath = path.join(ROOT, relPath);
  const before = fs.readFileSync(absPath, 'utf8');
  const after = transform(before);

  if (after === before) {
    console.warn(`  ! no change: ${relPath} (old version string not found?)`);
    return;
  }

  fs.writeFileSync(absPath, after);
  changedFiles += 1;
  console.log(`  ${relPath}`);
}

if (checkMode) runCheck(newVersion);

console.log(`Rust crates: ${oldVersion} -> ${newVersion}`);
for (const relPath of RUST_FILES) {
  replaceInFile(relPath, (content) =>
    content.replaceAll(`version = "${oldVersion}"`, `version = "${newVersion}"`),
  );
}

console.log(`\nJS package versions + @tomic/* deps: ${oldVersion} -> ${newVersion}`);
for (const relPath of JS_PACKAGE_FILES) {
  replaceInFile(relPath, (content) => {
    let next = content.replace(
      /"version":\s*"[^"]*"/,
      `"version": "${newVersion}"`,
    );
    next = next.replace(
      new RegExp(`("@tomic/[a-z-]+":\\s*")\\^?${escapeRegExp(oldVersion)}(")`, 'g'),
      (_match, prefix, suffix) => `${prefix}^${newVersion}${suffix}`,
    );
    return next;
  });
}

console.log(`\nTemplate @tomic/* deps only (own app version untouched): ${oldVersion} -> ${newVersion}`);
for (const relPath of TEMPLATE_PACKAGE_FILES) {
  replaceInFile(relPath, (content) =>
    content.replace(
      new RegExp(`("@tomic/[a-z-]+":\\s*")\\^?${escapeRegExp(oldVersion)}(")`, 'g'),
      (_match, prefix, suffix) => `${prefix}^${newVersion}${suffix}`,
    ),
  );
}

console.log(`\nOther version fields: ${oldVersion} -> ${newVersion}`);
for (const relPath of VERSION_ONLY_JSON_FILES) {
  replaceInFile(relPath, (content) =>
    content.replace(`"version": "${oldVersion}"`, `"version": "${newVersion}"`),
  );
}

console.log(`\nFlutter app (build number kept): ${storeVersion(oldVersion)} -> ${storeVersion(newVersion)}`);
replaceInFile(FLUTTER_PUBSPEC, (content) =>
  content.replace(FLUTTER_VERSION_RE, `version: ${storeVersion(newVersion)}`),
);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

console.log(`\n${changedFiles} file(s) updated.`);
console.log('\nNext steps:');
console.log('  cargo update --workspace');
console.log('  cargo update -p atomic_lib --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml');
console.log('  cargo update -p atomic_lib --manifest-path packages/atomic_kotlin/rust/Cargo.toml');
console.log('  cd browser && pnpm install --lockfile-only');
console.log('  Update CHANGELOG.md and browser/CHANGELOG.md by hand.');
