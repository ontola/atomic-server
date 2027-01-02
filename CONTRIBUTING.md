# Guide for Atomic-Server contributors

First things first: I'm glad you're reading this!
Join our [Discord](https://discord.gg/a72Rv2P) to chat with other people in the Atomic Data community.
If you encounter any issues, add them to the [Github issue tracker](https://github.com/atomicdata-dev/atomic-server/issues).
Same goes for feature requests.
PR's are welcome, too!
Note that opening a PR means agreeing that your code becomes distributed under the MIT license.

If you want to share some thoughts on the Atomic Data _specification_, please [drop an issue in the Atomic Data repo](https://github.com/atomicdata-dev/atomic-server/issues).
Check out the [Roadmap](https://docs.atomicdata.dev/roadmap.html) if you want to learn more about our plans and the history of the project.

## Table of contents

- [Table of contents](#table-of-contents)
- [Translation \& Internationalization](#translation--internationalization)
- [Running \& compiling](#running--compiling)
  - [Running locally (with local development browser)](#running-locally-with-local-development-browser)
  - [Nix and NixOS](#nix-and-nixos)
  - [IDE setup (VSCode)](#ide-setup-vscode)
  - [Using Dagger](#using-dagger)
  - [Improve local compilation speed](#improve-local-compilation-speed)
  - [Cross compilation](#cross-compilation)
- [Git policy](#git-policy)
  - [Open a PR](#open-a-pr)
  - [Merging into `develop`](#merging-into-develop)
  - [Branching](#branching)
  - [Hotfixes](#hotfixes)
- [Testing](#testing)
- [Performance monitoring / benchmarks](#performance-monitoring--benchmarks)
  - [Tracing](#tracing)
    - [Tracing with OpenTelemetry (and SigNoz)](#tracing-with-opentelemetry-and-signoz)
    - [Tracing with Chrome](#tracing-with-chrome)
  - [Criterion benchmarks](#criterion-benchmarks)
  - [Drill](#drill)
- [Responsible disclosure / Coordinated Vulnerability Disclosure](#responsible-disclosure--coordinated-vulnerability-disclosure)
- [Releases, Versioning and Tagging](#releases-versioning-and-tagging)
  - [CI situation](#ci-situation)
  - [Publishing manually - doing the CI's work](#publishing-manually---doing-the-cis-work)
    - [Building and publishing binaries](#building-and-publishing-binaries)
    - [Publishing to Cargo](#publishing-to-cargo)
    - [Publishing to npm](#publishing-to-npm)
    - [Publishing server to Docker](#publishing-server-to-docker)
    - [Deploying to atomicdata.dev](#deploying-to-atomicdatadev)
    - [Publishing atomic-cli to WAPM](#publishing-atomic-cli-to-wapm)

## Translation & Internationalization

AtomicServer supports a small number of languages.
Most of these translations are done by AI and might contain mistakes, if you notice any feel free to [open an issue](https://github.com/atomicdata-dev/atomic-server/issues).

## Running & compiling

TL;DR Clone the repo and run `cargo run` from each folder (e.g. `cli` or `server`).

### Running locally (with local development browser)

- Run `cargo run` to start the server
- Go to `browser`, run `pnpm install` (if you haven't already), and run `pnpm dev` to start the browser
- Visit your `localhost` in your locally running `atomic-data-browser` instance: (e.g. `http://localhost:6747/app/show?subject=http%3A%2F%2Flocalhost`)
- use `cargo watch -- cargo run` to automatically recompile `atomic-server` when you update JS assets in `browser`

### Nix and NixOS

`flake.nix` provides a development shell and a package. Both need flakes enabled.

- `nix develop` gives you Rust (the version in `rust-toolchain.toml`), Node, pnpm, wasm-pack, wasm-bindgen and wasm-opt. On NixOS the prebuilt versions of those tools that `pnpm` and `wasm-pack` download can't run, so use this shell for the steps above (`cargo run`, `pnpm install`, `pnpm dev`, `pnpm run -r build`).
- `nix build` (or `nix run`) builds the server in the Nix sandbox. The sandbox can't build the data browser yet, so the result serves the API only, with a placeholder page. Embed a bundle you built in the dev shell with `.override { dataBrowser = /path/to/browser/data-browser/dist; }`.
- The package leaves out the server-side plugin runtime, because nixpkgs has no `wasm32-wasip2` standard library.
- `rust-toolchain.toml` and `flake.nix` must agree: the dev shell warns when nixpkgs ships a different Rust version. Update the pin with `nix flake update`.

### IDE setup (VSCode)

This project is primarily being developed in VSCode.
That doesn't mean that you should, too, but it means you're less likely to run into issues.

- **Tasks**: The `/.vscode` directory contains various `tasks` (open command palette => search "run task")
- **Debugging**: Install the `CodeLLDB` plugin, and press F5 to start debugging. Breakpoints, inspect... The good stuff.
- **Extensions**: That same directory will give a couple of suggestions for extensions to install.

### Using Dagger

Dagger is a tool that's used for building the project.
The `.dagger` directory and the `dagger.json` file contain most of the configuration.
Install the Dagger CLI from [here](https://docs.dagger.io/install/) and run the `dagger` command in the root of the project.
Then you can run the commands from the `.dagger/src/index.ts` file, e.g.
`dagger call build-browser`

If you want to output artifacts (e.g. binaries), use:
`dagger call --interactive release-assets export --pa
th="./build"`

You can pass secrets / ENVS to dagger like so:
`dagger call typedoc-publish --netlify-auth-token="env://NETLIFY_AUTH_TOKEN"`

If Dagger is taking up a lot of storage, run:
`dagger core engine local-cache prune`

Add `-i` to the command to run in interactive mode, add `--output` to save the output to a folder.
Note that the camelCase functions in the `index.ts` file are converted to kebab-case commands in the Dagger API.
Check out the [Dagger docs](https://docs.dagger.io/) for more information.

### Improve local compilation speed

- Use the [`mold`](https://github.com/rui314/mold) linker + create a `.cargo/config.toml` and add `[build] rustflags = ["-C", "link-arg=-fuse-ld=lld"]`
- Note: this is primarily for development on linux systems, as mold for macOS requires a paid license

### Cross compilation

If you want to build `atomic-server` for some other target (e.g. building for linux from macOS), you can use the `cross` crate, which requires `docker`.

```sh
cargo install cross
# make sure docker is running!
cross build --target x86_64-unknown-linux-musl --bin atomic-server --release
```

Check the Dagger index.ts file to see how cross compilation is done in the CI.

## Git policy

One long-lived branch: `develop`. Production and the live docs follow it: every green `develop` commit is deployed. Code reaches real users
fast, so a regression surfaces while the change is still fresh, instead of
piling up behind a release tag.

Do not add a `main` that is updated when you tag `develop`. A second pointer
for the same commit drifts (failed update job, a direct push, a PR against the
GitHub default), and a production that deploys from both `main` and `develop`
can disagree. `master` is not part of this flow either.

### Open a PR

- Branch from an up-to-date `develop`. Keeping up with `develop` afterwards is
  the trekmeester's job (see below), so you don't need to rebase an open PR.
- Open a PR against `develop`.
- Make sure all relevant tests / lint pass.

### Merging into `develop`

Only the **trekmeester** agent merges pull requests into `develop`. Everyone
else, human or AI agent, opens PRs and addresses review, but does not merge
into `develop` themselves.

The trekmeester also brings PRs up to date with `develop`. When a PR is
behind or conflicts, it does not wait for the author to rebase: it knows what
landed on `develop` since the PR branched (renames, moved code, reverted
approaches), so it is the one best placed to resolve the conflicts. Stacked
PRs are updated bottom-up, each onto its updated base. Branches that others
build on (like `feat/*` integration branches) get `develop` merged in rather
than rebased, so nobody's local checkout is rewritten under them. Every
conflict it resolved is listed in a PR comment, so the author can check the
result. The author is only asked when a conflict is a design decision, not a
mechanical one, or when a check that passed before now fails for a reason
that is theirs to judge.

### How this repo meets Ontola's engineering guidelines

Ontola's company-wide engineering guidelines allow a project to deviate when
it records why. This repo differs from them in two places (#3008):

- **CI before merging.** The guidelines ask that a change passes CI before
  it is merged. `main.yml` does not start on `pull_request`: a full run takes
  about two hours and needs the self-hosted runners, which pull-request events
  may never use. Instead, the trekmeester merges a PR only after a
  concluded green run on the exact head it merges. A single PR gets a
  dispatched run (Playwright light: `@smoke` and `@signin`); a batch gets a
  `trekmeester/combined-*` branch, which runs the full suite. Authors run
  the focused tests for their change locally and do not dispatch CI on every
  push. The full suite runs again on `develop`; when a merge turns `develop`
  red, a fix is pushed right away, or the PR is reverted if no quick fix
  is at hand.
- **Review record with batch merges.** The guidelines treat the PR review as
  the record that a change was reviewed. A batch lands as one squash commit
  through its batch PR (for example #2991), so the original PRs show as
  *closed*, not *merged*. The record stays complete because the batch PR
  links every included PR with its review verdict and the commit it was
  reviewed at, and each original PR gets a comment linking the batch PR and
  the green run it merged on.

Debug builds of the Flutter Android app follow the guidelines: every build
not signed with the Play upload key (debug, profile, and a local release
build) is `io.ontola.atomic.debug` and is called "atomic.place (debug)"
(`flutter/android/app/build.gradle`). The iOS app does the same for its debug
and profile builds. A release build keeps the store identity, because that is
the configuration TestFlight uses (`flutter/ios/Runner.xcodeproj`).

### Pre-commit checks

Run `cd browser && pnpm install` to install dependencies and activate the Husky
pre-commit hook (or `pnpm run prepare` there for an existing installation).
The hook checks a temporary copy of the Git index, so partially staged files
are checked as they will be committed. It leaves your working tree and staging
area untouched and blocks the commit if a check fails or a required tool is missing.

Browser changes run `pnpm run lint`, including the existing formatting checks.
Rust source, manifests, lockfile, and Cargo/toolchain configuration changes run
the main workspace's CI Clippy command with warnings treated as errors. This
uses the `light` feature and excludes the separate desktop and Flutter toolchains.
Installed browser dependencies and the Cargo target cache are reused. Other
changes, such as documentation alone, skip these checks.

Local Git hooks can be bypassed; CI remains the shared enforcement gate.

### Branching

Create new branches off `develop`. When an issue is ready for PR, open PR against `develop`.

### Hotfixes

Fix it on `develop` like any other change. Because every green `develop`
commit goes to production, the fix reaches it as soon as its pipeline passes;
there is no separate hotfix branch or tag. To get production back to a known
good state first, roll back (see [Deployments](#deployments)), then land the
fix or a revert on `develop`: the next green run deploys over a manual rollback.

## Testing

- We try to test at every level, unit tests, integration tests, e2e tests (playwright).
- When tests fail, first make sure the unit tests are green, then do integration tests, then to e2e.
- If e2e tests fail, try walking through the steps 1 by 1 either with the playwright debugger, or by simply reproducing the steps in your browser of choice.
- Feature-branch CI runs Playwright **light** (`@smoke` and `@signin`). `develop` requires the **full** suite. A `v*` tag push starts no run: the tagged commit already has a green develop run. `main.yml` picks the mode by ref (`develop`, `v*` tags and `trekmeester/combined-*` branches run full, any other dispatched branch runs light). Force either with the `workflow_dispatch` input `e2e` (`auto`, `light` or `full`). See `planning/e2e-light-heavy.md`.
- A full run on the self-hosted machines builds the browser tests once there and runs them on eight free GitHub-hosted machines (`browser` in `main-ci.yml`). `Browser result` passes only when every test ran exactly once and none failed. When one shard is red, "Re-run failed jobs" within a day reruns only that shard; after that the bundle is gone and all jobs must be rerun.
- After a batch merge, the first `develop` push can reuse the merged batch's
  successful full Dagger checks for up to six hours. Both runs must have the
  same Git tree, runner selector, Node and Dagger versions, platform and CI
  image digests. The job summary links the source run. Dagger regression
  tests, live docs, TypeDoc and downstream still run. A missing match or a
  rerun of all jobs performs fresh checks. Dispatch `main.yml` with `e2e=full` to force
  the entire suite.

Feature-specific browser journeys belong in `browser/e2e/tests/` and run through
the shared CI pipeline. For a focused run with CI's service setup, use Dagger
from the repository root (with `NETLIFY_TOKEN` set):

```sh
dagger call end-to-end --netlify-auth-token env://NETLIFY_TOKEN \
  --playwright-mode full --playwright-grep 'Pets'
```

Replace the grep expression with any test title or regular expression; a focused
run uses one shard. Use this for feature iteration instead of adding a
branch-specific workflow under `.github/workflows/`.

For independent Docker/Dagger engines, build the E2E artifacts once and copy
them to the browser workers. The bundle contains the optimized E2E server
(with its production frontend and WASM), the installed Playwright client image,
a complete Node 22 checks image (`checks.oci.tar`), and the complete test
inventory. Manifest version 2 hashes every artifact. Both images are prepared
in the same builder invocation so their WASM compilation is shared; the checks
image keeps the normal production build flags and full workspace/fixtures,
while the browser image retains its E2E routes. Obtain the manifest hash from the trusted
builder, rather than from an untrusted copy of the bundle:

```sh
commit=$(git rev-parse HEAD)
dagger call prepare-browser-bundle --source-commit "$commit" \
  export --path /absolute/path/browser-bundle
manifest_hash=$(shasum -a 256 /absolute/path/browser-bundle/manifest.json | cut -d ' ' -f 1)

# On each worker, check out the same commit and copy the bundle first.
# Give every worker a different index, from 1 through shard-count.
dagger call browser-shard --bundle /absolute/path/browser-bundle \
  --expected-commit "$commit" --manifest-sha256 "$manifest_hash" \
  --shard-index 1 --shard-count 20 --playwright-workers 1 \
  --playwright-retries 0 export --path /absolute/path/browser-results
```

Workers verify the manifest, file hashes, platform, pinned tool versions and
the actual checkout contents before importing the image. Each shard gets a
fresh server database and browser state. This path always selects the full
suite; it does not compile the frontend, WASM or server again. It returns
reports even when a browser assertion fails: the caller must require
`test-exit-code` to be zero and reconcile every test against the inventory.
Lint, compiler checks, Rust tests, JS integration, Flutter and documentation
checks still run independently; the shared E2E build does not replace them.
The DO runner executes `js-test`, `js-typecheck` and `typedoc-publish` through
`bundle-check`, importing the verified checks image instead of building the
workspace again. Typechecking still runs every existing TypeScript check.
`js-test-integration` reuses the verified WASM package but retains its own
minimal Node setup and glibc debug server, profile and feature flags. All test
bodies execute with the run's fresh key. Missing, old-version or corrupt checks
artifacts are rejected rather than silently rebuilt on each worker.
Checks without this bundle dependency can run while the builder prepares it;
dependent checks start only after their worker has the validated bundle.

`dagger call browser-source-inputs` reports the exact source files and their
hashes before compilation. The fingerprint excludes generated package stores,
Python bytecode and empty directories; ordinary source files and symlinks,
including untracked source files, still count. The temporary runner compares
these inputs after setup and before building, retaining file-level diagnostics
when two checkouts differ.

For repeated jobs on the same machine, use the host artifact cache. Run this
from the checked-out repository root, with separate absolute cache and output
paths:

```sh
python3 scripts/ci-browser-build.py --source-commit "$(git rev-parse HEAD)" \
  --cache-root /var/cache/atomic-ci/browser-bundles \
  --output /opt/atomic-ci/share/bundle \
  --receipt /opt/atomic-ci/build-result.json --cache-namespace browser-builder
```

A completed entry contains the successful build's original commit, command,
timestamps, exit code and manifest hash, protected by a completion marker.
Every reuse validates the actual checkout, tool versions and all bundle file
hashes through `validate-browser-bundle`. A valid hit runs no compiler,
package installation or image import. It reuses the successful build check
and feeds its exact outputs to the browser shards; the new receipt records
`cached` and retains the original build provenance. Missing, partial, corrupt
or mismatched entries are built into a temporary directory and published only
after success. Concurrent jobs share one writer per cache entry.

Set the temporary runner's optional `artifact_cache_dir` to the same host path
to use this automatically. A persistent filesystem or a Docker bind mount at
that path preserves complete bundles independently of the Dagger engine.
Ordinary Droplet storage is deleted with the machine; mount persistent storage
before the job when reuse across machines is required. The runner creates no
volumes. An older manually exported bundle without its successful-build
receipt and completion marker is rebuilt before entering this cache. Browser
commands can use the published bundle with a fresh results directory after an
interruption; the fleet's deadline and cleanup policy still apply.

The temporary DigitalOcean runner is `scripts/ci-fanout.py`. It takes an
external batch JSON file with the frozen source commit, worktree and runtime
directory, explicit account contexts and expected account UUIDs, and a node
count per account. Keep credentials and runtime state outside the checkout.
Required keys are `batch_key`, `source_commit`, `worktree`, `runtime_dir` and
`accounts`; each account supplies `context`, `expected_uuid` and `nodes`.
Optional `region`, `size`, `expected_hourly_rate`, `max_hours`, `workers` and
`retries` set the budget. The default is a four-vCPU Amsterdam machine and a
four-hour deadline. Optional `initial_nodes` (2 through the configured total)
limits the initial builder/check fleet; its default remains `min(total, 11)`.
All final shard identities remain fixed before provisioning. Set it to 3 to
start one builder and two check queues, then add browser machines after the
canary's receipt and source have been verified. Ordinary failed tests do not
block those independent shards. `build_jobs` (default 4, range 1–128) sets the explicit
Cargo compilation width for the build and independent checks;
`rust_test_threads` (default 0, range 0–128) overrides Rust test execution
threads only when nonzero. `workers` accepts 1–64 Playwright workers per
shard; its default remains one. `retries` is either 0 (no retry) or 1 (the
default: one final browser retry round). Both browser attempts disable
Playwright's immediate retries. Choose these widths for the actual CPU and
memory budget rather than assuming more parallel tests always finish sooner.
Standalone Dagger calls can use constructor `--build-jobs N` to override the
host profile, with `--max-build-jobs N` retaining its upper-cap behavior.

`server_workers` (default 0) requests 1–128 HTTP worker threads; 0 leaves the
server's existing automatic default, at most eight. The process descriptor
budget can reduce a requested width. It applies to browser services and native
JavaScript integration fixtures, including the final browser retry, and never
to the custom OCI probe module. Standalone Dagger calls use constructor
`--http-workers N`; the server itself accepts `--http-workers N` or
`ATOMIC_HTTP_WORKERS=N` (positive values only).

An optional `"worker_profile": "64-core"` chooses 32 HTTP workers and 24
Playwright workers per host; `"32-core"` chooses 16 and 12, and `"4-core"`
chooses 4 HTTP workers and 2 Playwright workers. These are opt-in
measurement profiles, not demonstrated fastest settings. Explicit `workers` or
`server_workers` values override their respective profile defaults, including
`workers: 1` and `server_workers: 0`. Without a profile the existing defaults
stay unchanged. Specify the matching machine `size` and rate: the read-only
provider plan rejects a profile whose vCPU count differs from that size. The
cloud launcher otherwise retains its existing 64-vCPU worker requirement;
select the explicit four-core profile for smaller workers. Its controller must
also have at most four vCPUs when using that profile.
Plans, phase results and retained summaries identify requested runtime widths;
server startup logs report the effective HTTP width after descriptor capping.
Browser receipts bind the requested widths to the scheduled source and shard.
A three-host 64-core profile can run up to 72 Playwright workers against three
isolated servers. This may increase contention, memory use and flakes; measure
latency, first-pass failures, CPU and total time/cost before adopting it.

For a warm-cache measurement, optional `cache_namespace` keeps the seeded Cargo
volume names stable across cloned engines; omitting it retains the per-batch/node
namespace. Give `test_run_key` a fresh safe identifier that differs from seed and
previous measurement keys. It reaches only test execution, so matching cached
test results cannot satisfy the benchmark. Empty keys retain normal CI caching.
Rust's combined nextest install/compile/run command and Flutter's post-Dart
bridge tail execute again; their Cargo target volumes can still reuse compiled
objects. Browser execution already has its own per-invocation nonce.

The fixed `"supplemental_profile": "pr2621-native-private-v1"` adds the
required native and private Vault matrix to a three-worker cold run with
`cold_scratch_gib: 200`. It cannot be combined with selected-check mode. Supply
a verified `private_input` capsule descriptor from the protected export helper;
its archive contains filtered source at one exact private commit, never Git
history, environment files or credentials. The cloud launcher stages it on the
controller boot disk and waits for a source/hash-bound acknowledgment before
worker allocation. Neither the capsule nor raw private output belongs on the
retained artifact disk.

Node two runs actual native peer/Vault recovery and the Iroh/WebRTC acceptance;
node three runs private workspace/managed-node checks and both full-workspace
Vault journeys. Each host finishes its ordinary public check queue, then its
supplemental group, then its browser shard. Completed supplemental test failures
remain visible while independent checks continue. Missing, skipped, wrong-source
or failed supplemental evidence prevents overall success and early worker
removal. `supplemental_jobs` (default 16, range 1–32) bounds container CPU and Cargo
compile width; it does not raise the campaign deadline or budget.

The native harness supports `NATIVE_RECOVERY_BUILD_ONLY=true` to build matching
artifacts without claiming test or Clippy success. A caller using it must run
Clippy independently and invoke `NATIVE_RECOVERY_CASE=peer` and `=vault`
separately. Unset case selection retains the original combined run. Supplemental
private logs, profiles, signed URLs and raw browser reports stay on temporary
protected scratch; retained results contain constructed receipts and only known
synthetic native PNGs. Image preparation currently runs inside the exclusive
supplemental phase, avoiding unmeasured competition with the public check queue.
A one-hour ceiling bounds the attempt; no full cold native/private completion
time or 24-browser-worker stability has yet been established.

For a focused Flutter refresh, optional `"check_only": "flutter-test"` runs
only the standalone Flutter check on one worker. The configured fleet size and
price ceiling remain conservative (the cloud launcher still prices the complete configured fleet), but
the other planned workers are never created. The plan explicitly reports
`validation_scope: selected-check`, one initial worker, `check_jobs:
[flutter-test]` and zero browser shards. This mode skips the browser build,
portable OCI probe and browser tests; its successful source-pinned receipt
certifies Flutter analysis, root Flutter tests and Rust bridge tests only.
It retains the normal watchdog, deadline, source verification, artifact retrieval
and resource cleanup. Other check names are rejected before provider access.
Omit `check_only` for the unchanged full pipeline. A selected check pass cannot
replace full CI or relabel an older build/test receipt as a new-source pass.

The tiny cross-engine probe ships with the runner.
`plan` checks capacity and prices without creating resources; `run` builds and
runs the checks, then distributes the bundle directly to the browser workers:

```sh
python3 scripts/ci-fanout.py --config /absolute/private/batch.json plan
python3 scripts/ci-fanout.py --config /absolute/private/batch.json run
python3 scripts/ci-fanout.py --config /absolute/private/batch.json status
# To stop and remove only this batch's resources:
python3 scripts/ci-fanout.py --config /absolute/private/batch.json cleanup
```

Startup first waits for the builder to be ready, including its restored-engine
proof when using the warm runner. The other initial machines then bootstrap
concurrently while the builder prepares its portable fixture and Dagger API.
For a three-machine run, this starts both other machines at that point. The
builder and one peer must still pass the cross-engine OCI probe and source
preflight before the real build starts. The probe writes and removes the bundle
paths, so it never overlaps that build. Successful API preparation is recorded
once for the exact node and source; unrelated startup attempts are joined before
failure cleanup reconciles their resources.

The plan distinguishes allocation from validation:
`canary_before_remaining_nodes` is false because initial peers are allocated
before the two-machine probe. `builder_ready_before_parallel_initial_nodes` and
`two_machine_preflight_before_real_build` describe the startup/build gates.
`browser_canary_before_additional_shards` remains true for machines beyond the
initial check fleet; they start after the first imported browser shard has been
verified. These scheduling changes do not expand the configured fleet or budget.

The runner records machine lifetimes and actual hourly prices, saves logs and
browser reports, and removes its temporary machines and keys. A separate
watchdog enforces the configured deadline (four hours by default). Completed
checks are not repeated merely to occupy otherwise idle machines; additional
browser workers beyond the initial check fleet start after the build is ready.
The first imported browser shard must return a complete, source-verified report
before those additional machines are created. Completed check or browser assertion failures are
collected while later independent checks and browser shards continue. The
runner reconciles all ten checks and the complete browser inventory before
starting the final retry round. Only completed, unexpected browser failures
are selected again, using the same verified bundle and a fresh isolated server.
Passing and intentionally skipped tests are not rerun. Retry selection is
validated before execution; a missing or corrupt selection cannot fall back
to running the whole suite. Failed workers remain available until this round,
within the original deadline; workers that passed can be removed earlier.
The original reports and traces remain available alongside the retry reports.
The combined JSON report classifies a recovered failure as `flaky`, preserving
both attempts. Read the validated aggregate at `runtime_dir/browser-merged.json`
or each worker's `results/browser-merged/test-results.json`; the original
`results/browser/browser/test-results.json` deliberately keeps the first pass.
Custom schedulers call `finish_validation` after all first-pass futures finish;
it validates coverage and performs the final round before the aggregate gate.
A failed check, persistent browser failure, missing test or
unexpectedly skipped/interrupted retry keeps the result red. Other CI checks
are not automatically repeated as whole suites.
Source, build, transport, malformed-report and deadline errors still stop the
run because the remaining results could not be validated safely.
The bundle is shared directly between DO machines. Controller backup defaults
to disabled (`host_bundle_backup: false`); explicitly enabling it copies the
completed bundle and original build receipt to `artifact_archive_dir` in the
background, bounded to 120 seconds and the original deadline. Only a fully
verified archive can restore a same-commit build on a fresh runner. A
browser-preparation failure preserves an already-running Rust check within the
existing deadline; explicit interruption and the deadline still stop the run.
Failed backups are reported, and cleanup cancels unfinished transfers.
Full-suite acceptance requires successful independent checks and an exact,
disjoint union of all browser shard reports. Quota and a listed machine size
do not guarantee regional capacity. These commands do not dispatch GitHub CI.
Public-IP artifact transfers count against the sender account's bandwidth
allowance. The runner records payload bytes separately from compute costs;
the eventual bandwidth bill depends on that account's monthly usage and
allowance. See [DigitalOcean bandwidth billing](https://docs.digitalocean.com/platform/billing/bandwidth/).

For laptop-independent orchestration, use `scripts/ci-fanout-cloud-launch.py`.
Its read-only `plan` checks the configured 2–35 test machines plus a small
separate controller, a regional 10-GiB volume and the complete time/cost bound.
The account quota must fit the maximum fleet and controller, even when only
three test machines start initially. An explicit budget up to $10 is supported;
the default remains $7.50. Select a finite `max_hours` (at most four) from that
budget and the full-fleet rate, including cleanup and transfer reserves. Only
`launch` provisions resources. Cloud-init starts separate supervisor and
reaper services before tool installation, so closing the monitoring connection
does not stop CI. The absolute deadline starts before the first paid volume allocation and
includes controller bootstrap time. Retries and recovery cannot extend it.
Credentials and the live runtime stay on the temporary controller boot disk;
only allowlisted evidence and verified build archives are copied to the
explicitly retained volume. `collect` retrieves reports, never the large build
cache. After collecting, `finalize` requests controller removal; the independent
reaper also removes it at the original deadline when the laptop is offline.
The build volume remains paid storage until deliberately removed. See the
[DO operator guide](docs/skills/atomic-do-ci/references/operations.md) for the
configuration, ownership/recovery rules and result interpretation. This wrapper
runs the existing ten-check/full-browser scheduler; it is not another test lane.

```sh
# Make sure nextest is installed
cargo install cargo-nextest
# Runs all tests
# NOTE: run this from the root of the workspace, or else feature flags may be excluded
cargo nextest run
# Run specific test(s)
cargo nextest run test_name_substring
# End-to-end tests, powered by PlayWright and Atomic-Data-Browser
# First, run the server
cargo run
# now, open new terminal window
cd browser && pnpm i && pnpm test-e2e:light   # @smoke + @signin, matches feature-branch CI
# full suite (develop / before a release)
pnpm test-e2e
# if things go wrong, debug!
pnpm run test-query {testname}
```

The workspace Rust test profile uses optimization level 1 to reduce repeated
real database/bootstrap and signed-fixture execution costs. Debug assertions and
arithmetic overflow checks remain enabled. This affects `cargo test` and
`cargo nextest run`, including Dagger's Rust tests; ordinary development builds,
release/E2E builds and the workspace-excluded Flutter bridge retain their own
profiles. An initial test compile can take longer, so compare compilation and
execution times separately when evaluating a change.

TablePage and shared-package PR changes also run the separate **Table package**
workflow. It checks the SDK-aware package, application consumer types, real WASM
formula behavior and packed dependencies/locales without running the full Rust
suite. Its isolated WASM target and checkout-local tool install use an exact
OS/architecture/Rust-input cache key. Cargo still runs on a cache hit; download
and pnpm caches only avoid fetching dependencies again. Full integration CI
remains necessary for a combined merge candidate.

## Performance monitoring / benchmarks

We want to make Atomic Server as fast as possible.
For doing this, we have at least three tools: tracing, criterion and drill.

### Tracing

There are two ways you can use `tracing` to get insights into performance.

#### Tracing with OpenTelemetry (and SigNoz)

- Run the server with `--trace opentelemetry` and add `--log-level trace` to inspect more events
- Sign up for [SigNoz Cloud](https://signoz.io/) (free trial available) or run SigNoz locally with Docker
- Add the following to your `.env`:

```sh
ATOMIC_TRACING=opentelemetry
OTEL_EXPORTER_OTLP_PROTOCOL=grpc
OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.<region>.signoz.cloud:443
OTEL_EXPORTER_OTLP_HEADERS=signoz-ingestion-key=<your-key>
```

- Visit SigNoz to inspect traces and logs: `https://app.signoz.io/`

For local development without a cloud account, you can run SigNoz locally:

```sh
git clone https://github.com/SigNoz/signoz.git
cd signoz/deploy && docker compose up
```

Then set `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4317` (no TLS needed locally).

#### Tracing with Chrome

- Use the `tracing::instrument` macro to make functions traceable. Check out the [tracing](https://docs.rs/tracing/latest/tracing/) docs for more info.
- Run the server with the `--trace chrome` flag.
- Close the server. A `trace-{unix-timestamp}.json` file will be generated in the current directory.
- Open this file with <https://ui.perfetto.dev/> or `chrome://tracing`. This will show you a flamegraph that you can zoom into.

### Criterion benchmarks

We have benchmarks in the `/lib/benchmarks` folder. Make sure there's a benchmark for the thing you're trying to optimize, run the benchmark, then make some changes to the code, then run the benchmark again. You should be able to see the difference in performance.

```sh
# install criterion
cargo install cargo-criterion
# go to atomic-server root folder - don't run benchmarks in `./lib`
cd ..
# run benchmark
cargo criterion
# or if that does not work
cargo bench --all-features
```

### Drill

HTTP-level benchmarking tool.
Sends a ton of requests, measures how long it takes.

```sh
cargo install drill
drill -b benchmark.yml --stats
```

## Responsible disclosure / Coordinated Vulnerability Disclosure

If you encounter serious security risks, please refrain from posting these publicly in the issue tracker.
We could minimize the impact by first patching the issue, publishing the patch, and then (after 30 days) disclose the bug.
So please first send an e-mail to <joep@ontola.io> describing the issue, and then we will work on fixing it as soon as possible.

## AI-assisted contributions

Using AI tools or language models to help write, review, document, test, or understand code is welcome.
Contributors remain responsible for everything they submit, regardless of how it was produced. In particular, AI-generated changes should be reviewed for correctness, security, licensing, maintainability, and unnecessary complexity before submission.
We believe AI can be useful for improving software while also recognizing that increasingly capable AI systems may create serious societal and safety risks. Allowing AI-assisted development here should not be interpreted as an endorsement of unrestricted AI development or deployment.

## Releases, Versioning and Tagging

Releasing is one PR plus one tag. Every user-facing PR adds a line under `## UNRELEASED` in `CHANGELOG.md` (and `browser/CHANGELOG.md` for JS changes). The **Prepare release** workflow (`.github/workflows/prepare-release.yml`) runs every Tuesday 07:00 UTC, and on demand (Actions, "Prepare release", optional `version`, default the next patch). It does steps 4 to 7 below and opens a `Release vX.Y.Z` PR against `develop`: the version bump, regenerated lockfiles, and the changelog with `UNRELEASED` moved into a dated section plus a list of merged PRs the changelog did not mention. Edit the changelog on that branch if needed and merge when green. The **Tag release** workflow (`.github/workflows/tag-release.yml`) comments on the merged PR; the owner replies `/release` (on the web or in the mobile app), and the workflow checks that the comment is the owner's (by GitHub user id), waits for the develop pipeline on the merge commit to pass, and pushes the tag (step 8). The scheduled run does nothing when `develop` has no commits since the last tag or a `release/v*` PR is open. Pull requests opened with `GITHUB_TOKEN` do not start CI by themselves; dispatch CI on the release branch as for any PR (see `AGENT_WORKFLOW.md`). For a minor or major version, dispatch it with `version`. The manual steps below remain the fallback.

1. Commit changes
1. Make sure all tests run properly
1. Pick one version for the release, a plain `X.Y.Z`. We do not use pre-release suffixes (`-beta.N`, `-rc.N`): the code is already running in production and on testers' phones before it is tagged.
1. Bump every version site in lockstep — 15 of them across the Rust crates, the
   `@tomic/*` packages, the starter templates' dependency constraints and
   `desktop/tauri.conf.json`:

   ```sh
   node scripts/bump-version.mjs <old-version> <new-version>
   ```

   Do not do this by hand. The sites do not share a single source of truth, and
   a `grep` for the old version has been observed to silently miss one
   (`browser/lib/package.json`), which would publish a mismatched set to npm.
1. Regenerate lockfiles after version changes:
   - `cargo update --workspace` — **not** `cargo metadata --no-deps`, which
     skips resolution and leaves the workspace members' own versions stale in
     `Cargo.lock`.
   - `cargo update -p atomic_lib --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml`
     and `cargo update -p atomic_lib --manifest-path packages/atomic_kotlin/rust/Cargo.toml`:
     the Flutter bridge and the Kotlin binding are outside the workspace and
     have their own lockfiles.
   - `cd browser && pnpm install --lockfile-only`
1. Confirm nothing lagged behind:

   ```sh
   node scripts/bump-version.mjs --check <new-version>
   ```
1. Update the `CHANGELOG.md` files (browser and root). Only ever add a section
   for a version you are actually about to tag — a section for a release that
   never shipped is worse than no section, see the `[v0.40.2]` entry for how
   confusing that gets.
1. Tag `v<version>` and push it. Nothing is tagged without the owner's approval: `tag-release.yml` does it after the owner comments `/release` on the merged release PR, or the owner tags by hand. CI
   publishes crates.io, npm, pub.dev (the Dart packages), Docker, GitHub release assets and desktop
   installers. It does not deploy: production already runs the commit, because
   it followed `develop`. The tag marks which build goes to the App Store and
   Play production, which is still done by hand. Publish crates or npm by hand
   only when CI failed (see [Publishing manually](#publishing-manually---doing-the-cis-work)).
   Before publishing crates, CI runs `scripts/check-fresh-crate.sh`, which
   checks that `atomic_lib` compiles in a new project without our lockfile.

The following should be triggered automatically:

- Push the `v*` tag, a Release will automatically be created on Github with the binaries. This will read `CHANGELOG.md`, so make sure to add the changes from there.
- The same tag publishes Rust crates to crates.io and `@tomic/*` packages to npm (`latest`).
- The main action required on this repo, is to _update the changelog_ and _tag releases_. The tags trigger the build and publish processes in the CI.

Note:

- We use [semver](https://semver.org/), and are still quite far from 1.0.0.
- The version for `atomic-lib` is the most important, and dictates the versions of `cli` and `server`. When `lib` changes minor version, `cli` and `server` should follow.

### CI/CD pipeline

- Github Action for `push`: builds + tests + docker (using `dagger`, see `.dagger` and the `.github` folders)
- Github Action for green `develop`: ask atomic-saas to deploy atomic.place, deploy atomicdata.dev + live docs, and upload to TestFlight and Play internal testing (`deploy_develop.yml`, `flutter-develop.yml`)
- Github Action for `tag`: create release + publish binaries + crates.io + npm + Docker (no deploy)
- Docker tags should include immutable release tags such as `0.41.0`. `latest` is useful as a convenience tag, but downstream consumers such as Home Assistant add-ons need a changing version tag to reliably detect updates.

### Deployments

Nothing deploys until its pipeline is green.

| Trigger | Deploys to | Docs / apps |
| --- | --- | --- |
| green `develop` | atomicdata.dev | the live docs + typedoc sites; TestFlight and Play internal testing |
| a `v*` **tag** | nothing | nothing (crates.io, npm, pub.dev, Docker, GitHub release, desktop installers only) |

Production follows `develop` directly (staging.atomicdata.dev was dropped on
17 December 2026): `deploy_develop.yml` asks atomic-saas to deploy atomic.place
and deploys the tested commit to atomicdata.dev. `deployment.yml` health-checks
the host and rolls back on failure. Right before production it re-checks that
the commit is still the `develop` tip, so a slow run can never push an older
commit over a newer one. Live docs publish from
the same `develop` run, so docs.atomicdata.dev describes what production runs.
The `flutter-develop.yml` workflow ("Apps from green develop") builds the iOS and
Android apps from the same commit with a build number of minutes since the Unix
epoch, so it always increases, and uploads them to TestFlight and Google Play
internal testing (Play needs the `PLAY_SERVICE_ACCOUNT_JSON` secret; without it
the upload is skipped and noted in the run summary). A newer green `develop`
supersedes an older pending app run. Store releases stay manual.

Docs publishing runs in parallel with the tests inside the Dagger pipeline, so a
`develop` commit that fails e2e may still update the live docs. Production does
not move in that case.

Which release is this? Ask for the commit: production's sha is in the deploy run.
Tags are for published artifacts (crates, packages, installers), not for
deploys.

There is no `main` branch, and nothing should refer to one. See
[Git policy](#git-policy).

`release-plz` used to live here, triggered on pushes to `main` — a branch this
repo does not have — so it never ran once, while holding a
`CARGO_REGISTRY_TOKEN`. It is gone rather than repointed. It versions Cargo
crates, and a release here is one version across four Rust crates, twelve
`@tomic/*` packages and `desktop/tauri.conf.json`; it would have bumped one half
and left the other failing `bump-version.mjs --check`. It also generates
changelogs from commit subjects, and these changelogs are written by hand on
purpose.

Both deploy workflows refuse to run against a commit whose pipeline has not
passed. They used to trigger on `push`, which ran the deploy and the pipeline at
the same time, so a red build did not stop the deploy — it just told you
afterwards. Removing that gate is easy to do by accident, so:

- **The `develop` deploy** waits on `workflow_run`: _Main pipeline: build, lint, test_ must
  **conclude successfully** on `develop`, and only then does the tested commit
  deploy. Moving it back to `push` removes the gate, not just the delay.
- **Production** is a job in the same `deploy_develop.yml` run, so it has the
  same gate. A manual dispatch of `deploy_develop.yml` deploys a ref to
  production after the same CI check. Manual dispatches of
  `deploy_production.yml` have a `verify` job that asks the API whether a
  successful pipeline exists for the commit, and the deploy `needs:` it.
  `skip_ci_check` exists for emergencies and should feel like a decision.

Two consequences worth knowing:

- `workflow_run` checks out the **default branch**, not the commit that passed.
  `deploy_develop.yml` therefore passes `github.event.workflow_run.head_sha` into
  `deployment.yml`'s required `ref` input; production gets the same sha. Leaving it out deploys something other than what CI tested, silently.
- Docs publishing is opt-in per ref. `dagger call ci` takes `--publish-docs`,
  and `main-ci.yml` passes it only on `develop`, the branch production follows.
  Without it Netlify gets a preview deploy. This used to be unconditional
  `--prod`, which meant pushing any feature branch republished the public
  documentation.
- Playwright is `--playwright-mode light` on dispatched feature branches (`@smoke` and `@signin` only)
  and `full` on `develop`, `v*` tags and `trekmeester/combined-*` batch branches.
  `main.yml`'s `pick` job chooses; `dagger call ci` defaults to `full`
  so omitting the flag cannot shrink a release gate. Override from the
  `workflow_dispatch` `e2e` input (`auto`, `light`, `full`). (Do not name the Dagger flag
  `--e2e-mode`: the CLI camelCases it to `e2EMode` and the call fails.)

Every deploy then has to prove itself: the job polls `/server` on the target
until it answers `200` (with enough patience for a store migration). A deploy
that "succeeds" while the process crash-loops is otherwise invisible — that
happened, and a host stayed dead for over an hour behind a green checkmark.

If the health check fails, the job restores the previous binary automatically.
Each deploy leaves a timestamped copy, so the last one that actually served
traffic is still on disk. The rollback deliberately **does not touch the
store**: if the new binary migrated it on boot, an older binary may not read it
back, and a rollback that quietly mangles data is worse than an outage. Use the
export taken during the deploy, and expect to think.

To deploy a specific commit — a rollback, or a fix that cannot wait for a full
pipeline — use the `workflow_dispatch` on either deploy workflow and give it a
ref. Dispatching `deploy_develop.yml` deploys that ref to production after the
CI check (default `develop`). This is also the rollback path: dispatch
`deploy_production.yml` with the older sha you want live, which redeploys any
commit. Production dispatch has no default on purpose: type the sha you mean.
To require human approval for production,
add reviewers to the `production` environment in the repository settings; the
environment is already declared, so no workflow change is needed.

### Publishing manually - doing the CI's work

If the CI scripts for some reason do not do their job (building releases, docker file, publishing to cargo or npm), you can follow these instructions:

#### Building and publishing binaries

1. `cargo build --release`
1. Create a release on github, add the binaries

#### Publishing to Cargo

1. Update the versions in cargo.toml files using Semantic Versioning.
1. run `cargo publish` in `lib`, than you can run the same in `cli` and `server`

OR

1. Install `cargo install cargo-release` and run `cargo release patch`

#### Publishing to npm

CI does this on a `v*` tag (`release.yml` `npm` job) through npm Trusted
Publishing, so no token is stored. By hand:

1. `cd browser && pnpm install --frozen-lockfile`
1. `pnpm --filter "@tomic/lib..." run build`, then the same for `@tomic/react`, `@tomic/cli`, `@tomic/svelte`, `@tomic/create-template`, `@tomic/plugin`, `@tomic/edit-mode`, `@tomic/form-renderer` and `@tomic/mcp`
1. `pnpm publish -r --no-git-checks --ignore-scripts --access public --tag latest`
   - `--ignore-scripts` skips `prepublishOnly`. Build first (step 2);
     `@tomic/lib`'s `attw` currently crashes and would fail the publish.
   - Never `pnpm npm publish`: it skips the `workspace:*` rewrite and publishes a package that cannot resolve `@tomic/lib`.

#### Publishing server to Docker

Docker publishing is handled by the Dagger pipeline. Prefer publishing immutable version tags and, when appropriate, `latest`.

1. build and publish: `dagger call create-docker-images --tags 0.41.0 --tags latest`
1. run, make sure it works: `docker run -p 9883:80 ghcr.io/ontola/atomic-server:0.41.0`

For a single local ARM64 image, use `dagger call create-docker-image --target aarch64-unknown-linux-musl export --path /tmp/atomic-server.tar`, then load and tag it with Docker.

#### Deploying to atomicdata.dev

Merge to `develop`; a green run deploys it. To deploy a commit by hand (or
roll back), run the
[`deploy_production` GitHub Action](https://github.com/atomicdata-dev/atomic-server/actions/workflows/deploy_production.yml)
and pass that ref.

Or do it manually:

1. `cd server`
1. `cargo build --release --target x86_64-unknown-linux-musl --bin atomic-server` (if it fails, use cross, see above)
1. `scp ../target/x86_64-unknown-linux-gnu/release/atomic-server atomic:~/atomic/server/atomic-server-v0.{version}`
1. `ssh atomic` (@joepio manages server)
1. `service atomic restart`

```sh
# logs
journalctl -u atomic.service
# logs, since one hour, follow
journalctl -u atomic.service --since "1 hour ago" -f
```

#### Publishing atomic-cli to WAPM

1. Install `wasmer` and `cargo-wasi`.
1. `cd cli`
1. run `cargo wasi build --release --no-default-features` (note: this fails, as ring does not compile to WASI [at this moment](https://github.com/briansmith/ring/issues/1043))
1. `wapm publish`

## Coordinated Rust updates

Server and SaaS use the same exact Rust release, selected by each repository's
`rust-toolchain.toml`. CI pins and Dagger's `RUST_VERSION` must match it. The
Server-owned checker validates those copies; do not switch a workflow or Docker
image back to floating `stable`/`rust:bookworm`.

For an update, create branches with the same name in both repositories. Existing
paired-branch CI resolves both heads to commit SHAs and tests that exact pair.
Update both toolchain files, the workflow pins, and Dagger's version together.
Keep separate committed `Cargo.lock` files. Update selected shared versions with
`cargo update -p NAME@OLD --precise VERSION`, then run from the Server checkout:

```sh
python3 scripts/check-rust-alignment.py --saas ../atomic-saas
cargo metadata --locked --format-version 1 > /dev/null
(cd ../atomic-saas && cargo metadata --locked --format-version 1 > /dev/null)
```

The check compares Loro (including common transitive Loro crates), Iroh, Serde,
JSON, Ed25519/Curve25519, Tokio, Reqwest, and Object Store. It fails on different
resolved version sets, including additional prereleases. Other dependencies may
differ: SaaS's own redb database intentionally still uses major 2 while Server
uses major 4. Add a crate to the policy when its alignment matters; do not copy
whole lockfiles or force unrelated dependencies to match.

Development profiles also match (`line-tables-only` for local crates, no debug
info for dependencies). Features, targets, native toolchains, and intentionally
different CI profiles can still produce separate cached artifacts. A shared
build cache does not synchronize dependencies.

Paired Rust checks and SaaS build/release commands use `--locked` so source changes cannot silently
rewrite the tested dependency graph. Commit any needed lockfile updates in the
paired PR, run the affected Rust suites, and merge the pair together after CI.
The SaaS alignment gate requires the Server checker, so land the Server PR
before the SaaS PR when first introducing this policy.


The autonomous DO launcher also supports `cloud_worker_mode: "warm"`, separate
worker/controller regions and explicit snapshot companions. Temporary writable
cache clones are included in the bounded budget and independent cleanup; the
retained artifact disk is separate. See the
[operator guide](docs/skills/atomic-do-ci/references/operations.md#autonomous-snapshot-backed-workers)
for configuration, cache evidence and acceptance limitations.
