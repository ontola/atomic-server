#!/usr/bin/env node
// Turns the Dart packages in this checkout into what goes to pub.dev.
//
//   node tools/prepare-dart-publish.mjs <version> [--skip-cargo]
//        [--public-key <hex>] [--repository <owner/name>]
//
// In the repository the packages reach each other and atomic_lib by path, and
// carry `publish_to: none` so nobody publishes them by accident. That is what
// local development needs, so it stays. This script rewrites, in place:
//
// - the pubspecs of atomic_sync, atomic_sync_ui and atomic_sync_flutter:
//   `version: <version>`, no `publish_to`, sibling path dependencies become
//   `^<version>`, and `repository`, `homepage`, `issue_tracker` and `topics`
//   are filled in. The example app of atomic_sync_flutter gets the same
//   dependency rewrite for the package outside it.
// - each CHANGELOG.md gets a heading for <version> (an `## Unreleased` heading
//   is renamed, else a line is added), because pub.dev expects one.
// - atomic_sync_flutter/rust/Cargo.toml: atomic_lib from crates.io at exactly
//   <version> (both target blocks) and the crate version <version>; then
//   Cargo.lock is updated for just that change, and checked with `--locked`.
//   `--skip-cargo` leaves the lock alone, for a check that runs before
//   atomic_lib <version> is on crates.io.
// - atomic_sync_flutter/rust/rust-toolchain.toml: the repository's pinned
//   toolchain, so a build from source (and the precompiled binaries) use the
//   same Rust as the repository. Outside the repository there is no root
//   rust-toolchain.toml to find.
// - atomic_sync_flutter/rust/cargokit.yaml, only with a public key
//   (`--public-key` or CARGOKIT_PUBLIC_KEY): cargokit then downloads signed
//   precompiled binaries from this repository's GitHub releases. Without it
//   every app builds the Rust library from source.
//
// Run it in a clean checkout (CI does). The precompiled binaries are found by a
// hash of rust/src, Cargo.toml, Cargo.lock and cargokit.yaml, so the binaries
// must be built from exactly the files this script writes, and those must be
// exactly what is published. The release workflow prepares once and hands the
// same files to both.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
};
const skipCargo = args.includes('--skip-cargo');
if (skipCargo) args.splice(args.indexOf('--skip-cargo'), 1);
const publicKey = flag('--public-key') ?? process.env.CARGOKIT_PUBLIC_KEY ?? '';
const repository = flag('--repository') ?? 'ontola/atomic-server';
const [version] = args;

// pub accepts semver with an optional pre-release (`0.42.0-beta.1`).
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) || args.length !== 1) {
  console.error('Usage: node tools/prepare-dart-publish.mjs <version> [--skip-cargo] [--public-key <hex>] [--repository <owner/name>]');
  process.exit(1);
}
if (publicKey && !/^[0-9a-fA-F]{64}$/.test(publicKey)) {
  console.error('The cargokit public key must be 32 bytes of hex (from `dart run build_tool gen-key`).');
  process.exit(1);
}

/** Published packages, in the order they must be published (dependencies first). */
export const PACKAGES = ['atomic_sync', 'atomic_sync_ui', 'atomic_sync_flutter'];
const TOPICS = {
  atomic_sync: ['atomic-data', 'local-first', 'sync', 'database', 'crdt'],
  atomic_sync_ui: ['atomic-data', 'local-first', 'sync', 'widget'],
  atomic_sync_flutter: ['atomic-data', 'local-first', 'sync', 'database', 'ffi'],
};
const errors = [];
const pkgDir = (name) => path.join(root, 'packages', name);
const read = (file) => fs.readFileSync(file, 'utf8');

/** `  name:\n    path: ...` of a sibling package becomes `  name: ^version`. */
function hostSiblings(text) {
  return text.replace(
    new RegExp(`^(  (${PACKAGES.join('|')})):[ \\t]*\\n[ \\t]+path:[^\\n]*\\n`, 'gm'),
    (_m, key) => `${key}: ^${version}\n`,
  ).replace(
    new RegExp(`^(  (${PACKAGES.join('|')})): \\^\\S+$`, 'gm'),
    (_m, key) => `${key}: ^${version}`,
  );
}

/** Sets a top-level `key: value` line, after `after` when it is new. */
function setTopLevel(text, key, value, after) {
  const line = `${key}: ${value}`;
  const re = new RegExp(`^${key}:.*$`, 'm');
  if (re.test(text)) return text.replace(re, line);
  const anchor = new RegExp(`^${after}:.*$`, 'm');
  if (!anchor.test(text)) throw new Error(`no "${after}:" line to put ${key} after`);
  return text.replace(anchor, (m) => `${m}\n${line}`);
}

function preparePubspec(name) {
  const file = path.join(pkgDir(name), 'pubspec.yaml');
  let text = read(file);

  if (!new RegExp(`^name: ${name}$`, 'm').test(text)) errors.push(`${file}: name is not ${name}`);
  text = text.replace(/^publish_to:.*\n/m, '');
  text = setTopLevel(text, 'version', version, 'description');
  text = setTopLevel(text, 'repository', `https://github.com/${repository}/tree/develop/packages/${name}`, 'version');
  text = setTopLevel(text, 'homepage', 'https://docs.atomicdata.dev/flutter.html', 'repository');
  text = setTopLevel(text, 'issue_tracker', `https://github.com/${repository}/issues`, 'homepage');
  text = setTopLevel(text, 'topics', `[${TOPICS[name].join(', ')}]`, 'issue_tracker');
  text = hostSiblings(text);
  fs.writeFileSync(file, text);

  // What pub.dev would refuse or flag, checked here so it fails before upload.
  const description = text.match(/^description:\s*(?:>-?\s*\n)?([\s\S]*?)\n(?=\S)/m)?.[1]
    .split('\n').map((l) => l.trim()).join(' ').trim() ?? '';
  if (description.length < 60 || description.length > 180) {
    errors.push(`${file}: description is ${description.length} characters; pub.dev wants 60 to 180`);
  }
  if (/^\s+path:/m.test(text.split(/^dev_dependencies:/m)[0])) {
    errors.push(`${file}: still has a path dependency`);
  }
  for (const doc of ['LICENSE', 'README.md']) {
    const f = path.join(pkgDir(name), doc);
    if (!fs.existsSync(f) || read(f).trim().length < 20) errors.push(`${f}: missing or empty`);
  }
}

function prepareChangelog(name) {
  const file = path.join(pkgDir(name), 'CHANGELOG.md');
  if (!fs.existsSync(file)) {
    errors.push(`${file}: missing`);
    return;
  }
  let text = read(file);
  const heading = new RegExp(`^## \\[?v?${version.replace(/[.]/g, '\\.')}\\]?[ \\t]*$`, 'm');
  if (heading.test(text)) return;
  if (/^## Unreleased[ \t]*$/im.test(text)) {
    text = text.replace(/^## Unreleased[ \t]*$/im, `## ${version}`);
  } else {
    text = `## ${version}\n\n* Released with Atomic Server ${version}.\n\n${text}`;
  }
  fs.writeFileSync(file, text);
}

function prepareExample() {
  const file = path.join(pkgDir('atomic_sync_flutter'), 'example', 'pubspec.yaml');
  // The example keeps `path: ..` for the package it sits in; any other sibling
  // is outside the published archive, so it comes from pub.dev.
  const text = read(file).replace(
    /^(  (atomic_sync|atomic_sync_ui)):[ \t]*\n[ \t]+path:[^\n]*\n/gm,
    (_m, key) => `${key}: ^${version}\n`,
  );
  fs.writeFileSync(file, text);
}

function prepareRust() {
  const rustDir = path.join(pkgDir('atomic_sync_flutter'), 'rust');
  const manifest = path.join(rustDir, 'Cargo.toml');
  let text = read(manifest);
  text = text.replace(/^version = "[^"]*"/m, `version = "${version}"`);
  // Both target blocks; a second run (another version) rewrites its own pin.
  const pins = text.match(/atomic_lib = \{ (?:path|version) = "[^"]*",/g) ?? [];
  if (pins.length !== 2) errors.push(`${manifest}: expected 2 atomic_lib dependencies, found ${pins.length}`);
  text = text.replace(/atomic_lib = \{ (?:path|version) = "[^"]*",/g, `atomic_lib = { version = "=${version}",`);
  if (/atomic_lib = \{[^}]*path =/.test(text)) errors.push(`${manifest}: atomic_lib still has a path`);
  fs.writeFileSync(manifest, text);

  const channel = read(path.join(root, 'rust-toolchain.toml')).match(/^channel = "([^"]+)"/m)?.[1];
  if (!channel) errors.push('rust-toolchain.toml: no channel');
  fs.writeFileSync(
    path.join(rustDir, 'rust-toolchain.toml'),
    `# Written by tools/prepare-dart-publish.mjs from the repository's pin.\n[toolchain]\nchannel = "${channel}"\nprofile = "minimal"\n`,
  );

  const cargokit = path.join(rustDir, 'cargokit.yaml');
  if (publicKey) {
    fs.writeFileSync(
      cargokit,
      '# Written by tools/prepare-dart-publish.mjs. Binaries are signed with the\n' +
        '# private key of this public key; see docs/src/flutter.md.\n' +
        'precompiled_binaries:\n' +
        `  url_prefix: https://github.com/${repository}/releases/download/precompiled_\n` +
        `  public_key: ${publicKey.toLowerCase()}\n`,
    );
  } else if (fs.existsSync(cargokit)) {
    fs.rmSync(cargokit);
  }

  if (skipCargo) return;
  const cargo = (...a) =>
    execFileSync('cargo', [...a, '--format-version', '1', '--manifest-path', manifest], {
      cwd: rustDir,
      stdio: ['ignore', 'pipe', 'inherit'],
      maxBuffer: 256 * 1024 * 1024,
    });
  // Resolving writes the lock for the changed atomic_lib source and keeps
  // every other locked version: unlike `cargo generate-lockfile`, it does not
  // move the dependency graph that CI tested.
  cargo('metadata');
  cargo('metadata', '--locked');
  const lock = read(path.join(rustDir, 'Cargo.lock'));
  const entry = lock.split('[[package]]').find((p) => /^name = "atomic_lib"$/m.test(p));
  if (!entry?.includes(`version = "${version}"`) || !entry.includes('registry+https://github.com/rust-lang/crates.io-index')) {
    errors.push(`Cargo.lock: atomic_lib ${version} does not come from crates.io:\n${entry}`);
  }
}

/**
 * What cargokit needs in the published archive to build or download the
 * library. None of it may be gitignored, or pub leaves it out.
 */
function checkNativeFiles() {
  const dir = pkgDir('atomic_sync_flutter');
  const needed = [
    'rust/Cargo.toml', 'rust/Cargo.lock', 'rust/src/lib.rs', 'rust/src/frb_generated.rs',
    'rust/vendor/netdev/Cargo.toml', 'rust/vendor/netdev/src/lib.rs',
    'cargokit/run_build_tool.sh', 'cargokit/run_build_tool.cmd', 'cargokit/build_pod.sh',
    'cargokit/cmake/cargokit.cmake', 'cargokit/gradle/plugin.gradle',
    'cargokit/build_tool/pubspec.yaml', 'cargokit/build_tool/pubspec.lock',
    'cargokit/build_tool/lib/build_tool.dart',
    'android/build.gradle', 'ios/atomic_sync_flutter.podspec', 'macos/atomic_sync_flutter.podspec',
    'linux/CMakeLists.txt', 'windows/CMakeLists.txt', 'lib/atomic_sync_flutter.dart',
  ];
  for (const f of needed) {
    if (!fs.existsSync(path.join(dir, f))) errors.push(`atomic_sync_flutter/${f}: missing`);
  }
  // CMake and Gradle run this script directly.
  const tool = path.join(dir, 'cargokit/run_build_tool.sh');
  if (fs.existsSync(tool) && !(fs.statSync(tool).mode & 0o111)) {
    errors.push('atomic_sync_flutter/cargokit/run_build_tool.sh: not executable');
  }
  try {
    const ignored = execFileSync('git', ['check-ignore', ...needed.map((f) => path.join(dir, f))], {
      cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    if (ignored) errors.push(`gitignored, so pub would leave them out:\n${ignored}`);
  } catch {
    // Exit code 1: nothing ignored; 128: not a git checkout (a prepared copy).
  }
}

checkNativeFiles();
for (const name of PACKAGES) {
  preparePubspec(name);
  prepareChangelog(name);
}
prepareExample();
prepareRust();

if (errors.length) {
  console.error(`prepare-dart-publish: ${errors.length} problem(s):\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
console.log(
  `prepare-dart-publish: ${PACKAGES.join(', ')} at ${version}` +
    (skipCargo ? ' (Cargo.lock not updated)' : ', atomic_lib from crates.io') +
    (publicKey ? ', precompiled binaries on' : ', builds from source'),
);
