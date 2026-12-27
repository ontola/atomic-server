# AGENTS.md

Guidance for coding agents working in this repo.

## Local Setup

- `http://localhost:6747` — Vite dev server (frontend). (`cd browser && pnpm dev`)
- `http://localhost:9883` — local AtomicServer. (`cd server && cargo run`)

The frontend auto-updates via HMR. If changes don't appear, reload the page. If you edit `@tomic/lib` or `@tomic/react`, those packages may need a rebuild first.

## Fresh Worktrees

A new `git worktree` has no `browser/node_modules`, no built `dist/` and no
WASM; none of that is tracked. Set it up with:

```
cd browser && pnpm install && pnpm run -r build
cd ../server && cargo build
```

That is all; no workarounds needed. The build includes the WASM, and the
first run compiles wasm-pack into this worktree's own `.bin/` (about a
minute). Don't borrow the main checkout's wasm-pack or `public/wasm/`, and
don't build `@tomic/lib` separately first: `pnpm run -r build` orders the
packages itself. Builds leave `git status` clean. Node 22 (CI) through 26
work, vitest included.

The pre-commit hook lints and clippies a snapshot of the staged files. It
borrows this worktree's `node_modules` (so `pnpm install` must have run) and
skips the frontend build, so it needs nothing else.

## Claude Code Cloud Sessions

Claude Code on the web sessions are set up by three scripts in `.claude/hooks/`.
They only run when `CLAUDE_CODE_REMOTE=true`, so local sessions are unaffected.

- `session-start.sh`, the SessionStart hook registered in
  `.claude/settings.json`. It exports `ATOMIC_IP=0.0.0.0`: cloud containers have
  no IPv6, and the server otherwise fails with "Address family not supported by
  protocol". Then it runs `cloud-setup.sh`, starts `cloud-build.sh` in the
  background, and tells the agent how to wait for that build.
- `cloud-setup.sh` installs the Rust toolchain and WASM targets, wasm-pack,
  wasm-opt, `browser/node_modules` and the Playwright browsers for
  `@tomic/e2e`, and fetches the crates. Each step skips what is already there.
- `cloud-build.sh` builds the `@tomic/*` packages, then a debug
  `atomic-server` (which also builds data-browser and the WASM). It writes
  `/tmp/atomic-setup/packages.done` and `server.done` (`ok` or `failed`) when
  each step ends; the log is `/tmp/atomic-setup/build.log`.

Only a cloud environment's setup script is cached between sessions (a
filesystem snapshot, taken only when the script finishes in about five
minutes). Hooks run every session, and every session starts from a fresh clone.
So set the environment's setup script (environment settings, **Setup script**)
to:

```
bash /home/user/atomic-server/.claude/hooks/cloud-setup.sh || true
```

Then toolchains, the pnpm store, crates and browsers come from the cache, and
the hook blocks for about a minute (mostly linking `node_modules`). Without it
the hook installs them itself, taking a few minutes more. The server build
can't be cached either way, which is why it runs in the background.

These scripts pin versions and work around the cloud sandbox (for example, the
proxy blocks Playwright's CDN, so browsers come from the Chrome for Testing
mirror). When environment requirements change — `rust-toolchain.toml`, a new
Rust target, the wasm-pack or binaryen version, the Playwright version, a new
workspace package or build step — update them in the same PR, and test with
`CLAUDE_CODE_REMOTE=true .claude/hooks/session-start.sh`.

`pnpm test-e2e:local` builds the `e2e` cargo profile by default, a second cold
server build. In a cloud session, `ATOMIC_E2E_CARGO_PROFILE=dev pnpm
test-e2e:local <spec>` reuses the debug build instead (a green is still
trustworthy; see `browser/e2e/scripts/e2e-server.sh` on reading reds).

## Planning

Use the `./planning` folder to write plans and keep track of progress.
Use todo lists and checkboxes to track progress.
Make sure to update the planning as you find new insights and see outdated planning text.
Remove planning documents that are completed.

## Git

Base TablePage feature and fix branches on `develop-tablepage` and open their
PRs against `develop-tablepage`. For other work, open PRs against the default
branch, `develop`.

A green `develop` tip asks
ontola/atomic-saas to deploy atomic.place (its own gate also requires saas
`main` green), deploys atomicdata.dev and the live docs directly
(staging.atomicdata.dev was dropped 17 Dec 2026; `deployment.yml` health-checks
and rolls back, and the tip is re-checked right before production), and goes to
TestFlight and Google Play internal testing. A manual dispatch of
`deploy_develop.yml` deploys a ref after the CI check; `deploy_production.yml`
redeploys or rolls back any commit. Store releases (App Store, Play production) stay manual. Release tags
are plain `vX.Y.Z` (no pre-release suffixes), never pushed without the owner's approval (`tag-release.yml` tags a merged release PR once the owner comments `/release` on it; the workflow checks the commenter's GitHub user id); they
publish crates.io, npm, pub.dev, Docker, the GitHub release and desktop installers, and
deploy nothing. Do not introduce a `main` branch, treat `master` as production,
or add a job that fast-forwards `main` when a tag is pushed. Hotfixes are fixed
on `develop` and reach production with the next green run; roll back by
dispatching `deploy_production.yml` with an older sha. See `CONTRIBUTING.md`.

Every user-facing PR adds a line under `## UNRELEASED` in `CHANGELOG.md` (JS changes also in `browser/CHANGELOG.md`); the weekly `prepare-release.yml` PR turns it into the release notes.

Short-lived agent sessions: read [`AGENT_WORKFLOW.md`](./AGENT_WORKFLOW.md)
first. It covers dispatching CI on a PR branch, the paired atomic-saas branch,
plugin pin candidates, build and check gotchas, and decisions already made.

**Stop the vite dev server before any git operation that rewrites files** — a
rebase, a branch switch, a `git checkout -- .`. See below for why.

## GitHub issues

Add labels to every GitHub issue you create or triage. Reuse the repo's
existing labels (for example the type of issue and the area it touches) rather
than inventing new ones.

## Screenshots for UI changes

Every PR that changes the UI needs screenshots of the actual screen. Run the
app, open each changed view (Playwright or a browser), and capture it; include
mobile width when layout is affected. A text description of a UI change is not
enough for review.

Never commit screenshots to the repository, not even temporarily or in a
`planning/` folder. Share them in one of these ways instead:

- Attach them to a GitHub PR comment or the PR description (GitHub hosts the
  image, the repo stays clean).
- Upload them to external storage, such as an S3 bucket, and link them from the
  PR.
- Show them in chat to the developer you are working with.

## Translation catalogs (`browser/resource-ui/src/locales/*.po`)

Wuchale extracts these from source *as vite serves it*, so the dev server is a
second writer on tracked files. Four ways that has cost real time:

- **During a rebase.** The extractor rewrote the `.po` files between steps, so
  git reported "You must edit all merge conflicts" while `git diff` showed
  nothing unmerged. Stop vite first.
- **Two writers.** Two dev servers, or a dev server plus a build, race on the
  same catalogs and corrupt them. Symptom: `[i18n-404:NNN]` where a label
  should be. One vite at a time — a worktree has its own catalogs, so one per
  worktree is fine.
- **Catalogs that are not the extractor's fixed point.** If what is committed
  differs from what extraction produces, every dev-server start rewrites them,
  vite sees a file change, and the page reloads. That is not cosmetic: a reload
  abandons in-flight work, and this silently cancelled a destroy mid-test. If
  `git status` shows `.po` churn on a clean checkout, settle them and commit.
- **The compiled catalogs are a second artifact.** Wuchale compiles the `.po`
  files into `browser/resource-ui/src/locales/.wuchale/`, which is gitignored.
  `git checkout -- browser/resource-ui/src/locales/` resets the `.po` files
  and leaves the compiled output from another state; the two then disagree and *every indexed string shifts*.
  Missing entries show as `[i18n-404:NNN]`; shifted entries show a different
  real string, so nothing looks wrong and tests fail on the wrong element.
  Whenever you reset the `.po` files, also
  `rm -rf browser/resource-ui/src/locales/.wuchale` and restart vite. Do not make
  the `.po` files read-only to stop the rewrite; the compiled output goes
  stale instead.
- **Settle with `pnpm clean-translations`.** The
  `browser/resource-ui/wuchale.config.js` config ignores test files, which the
  vite plugin never sees, so the CLI and the dev server now
  extract the same catalog. After adding or removing UI text, run it in
  `browser/data-browser` and commit the `.po` files. A component whose strings
  never made it into the catalogs renders them blank in a production build,
  and only e2e notices. Check the diff doesn't drop real translations.
  With large removals `git diff` can show a kept entry (say "AI chat") as
  removed in one place and added in another, so compare msgids, not lines,
  before concluding a live string was lost. The dev server only marks unused
  entries obsolete (`#~`) and never removes them, so `--clean` also drops the
  obsolete entries that piled up since the last settle; that part is expected.
- **Extraction bugs are fixed in `browser/patches/wuchale@*.patch`.** Wuchale
  0.25 dropped markup inside JSX expressions, such as `{a && <p>{x}</p>}`
  followed by more markup: the text rendered but never reached the catalogs.
  If a visible string is missing from `en.po` after `pnpm clean-translations`
  and has no `@wc-ignore`, suspect the extractor before adding entries by
  hand; hand-added entries are removed by the next clean.

Strings a model reads — tool descriptions, prompts, instructions — must be
`@wc-ignore`d. A translated tool name is not a tool name. See
`browser/data-browser/CLAUDE.md` for the ignore syntax.

After touching anything that renders text, read the `.po` diff by hand: a
guarded element can silently drop sibling strings, and entries re-key when an
icon moves into a message.

## Running a branch for another device

`scripts/run-branch.sh <branch> [--tunnel]` builds a branch in its own worktree and target dir and serves it on 0.0.0.0.

- The app needs a secure origin (OPFS). Plain http works on `http://localhost` only; from a phone or tablet over `http://<lan-ip>` it fails with "This browser could not open local storage". Use `--tunnel` (cloudflared quick tunnel, public while it runs) or the Chrome flag `unsafely-treat-insecure-origin-as-secure`.
- The server derives the origin it accepts logins for from `ATOMIC_DOMAIN` (+ port, http). Behind a tunnel set `ATOMIC_DOMAIN` to the public host, otherwise the websocket auth fails with "does not name this server". `ATOMIC_SERVER_URL` is not read.
- Do not use tunnelto: it drops the websocket and the app stays on "Loading".
- A global `build-dir` in `~/.cargo/config.toml` is shared by every repo and carries one lock. A running `cargo run` then blocks every other cargo (also the one inside `wasm-pack`) silently at 0% CPU, which looks like a hung build. Set `CARGO_BUILD_BUILD_DIR` to a private dir, as the script and `build:wasm` do.

## Quick Dev Setup

Use the Charlotte MCP server and navigate to `http://localhost:6747/app/dev-drive` to instantly create a fresh agent.

In E2E tests, most specs use `test.beforeEach(before)` from `test-utils.ts`, which calls `devDrive(page)` and gives every test a fresh agent + drive. For a second browser context signed in as the same user, use `getDevDriveSecret(page)` after `before` has run. Call `devDrive(page)` directly only when a spec does not use the shared `before` hook.

## Charlotte / Browser Automation

- Operate the app at `localhost:6747` for quick iterations on react code.
- Start every session by navigating to `http://localhost:6747/app/dev-drive` to get a clean, authenticated state.
- If the app shows `Unauthorized` or `Something went wrong`, navigate to `/app/dev-drive` to fix it.

## Debugging process

1. Identify the bug, where it's coming from.
2. Reproduce the bug in a test at the cheapest layer that can fail: Rust /
   vitest first, then `browser/lib` `*.integration.test.ts` (real server, no
   UI), then one Playwright test. E2E is the most expensive. Tag `@smoke`
   (`smoke` in `browser/e2e/tests/test-utils.ts`) only if a failure means the
   first-hour demo is dead, and `@signin` (`signInJourney`) for a sign-in,
   onboarding or identity journey; extra operators and offline variants stay
   in the full suite. See `planning/e2e-light-heavy.md`.
3. After reproduction in a failing test, fix the bug until the test and all other tests are green again

## DevTools Console Helpers

In dev mode, `window.devtools` exposes diagnostics for inspecting a resource across every persistence layer. Run `devtools.help()` for the list. Most useful:

| call                         | what it does                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `devtools.inspect(subject?)` | JS store + WASM/OPFS + server HTTP GET, side-by-side. Defaults to the URL's `?subject=` (or current drive). |
| `devtools.opfsList(prefix?)` | Subjects in the WASM DB (default prefix `did:ad:`)                                                          |
| `devtools.wsLog(n?)`         | `console.table` of the last N commit log entries                                                            |
| `devtools.problems()`        | Resources currently loading, errored, or new                                                                |
| `devtools.forcePut(subject)` | Re-serialize a JS-store resource into OPFS with round-trip verification                                     |

Source: `browser/data-browser/src/helpers/devtools.ts`.

## Architecture Overview

Atomic Server is a graph database with real-time sync, built on **Loro CRDT** for conflict-free collaborative editing.

**Naming boundary:** Atomic Place (`atomic.place`) is the workspace product;
AtomicServer is its self-hostable server component. Optional managed accounts,
billing and signaling are implemented in the internal sibling `atomic-saas`
repository. Keep that repository's implementation details out of public FOSS
copy unless they explain an integration boundary.

**Account service and hosting hints.** Every build has one account service,
`atomic.place` by default (`VITE_DEFAULT_ACCOUNT_PORTAL` overrides it, or turns
it off). The app asks the service what it offers instead of asking "is this the
SaaS build": no new `isSaas`-style branches. The app contacts the service only
when someone opens a flow that needs it (save your work, sync, share), never at
page load. Registering is always optional and the no-account route (download
the secret, pair a device) sits next to it. Mentioning atomic.place hosting is
fine where it closes a real gap, through the shared `HostingHint` component: one
muted line and a plain link. The one exception is the Sync page, where Cloud
Server is offered once, as a card with a button and what it adds. A price only
appears when the service returns one; never hardcode prices. No toasts, banners,
pop-ups or blocking upsells.

### Vocabulary: unhosted drives

An **unhosted drive** is a drive no server hosts, so the store skips the server for it (no outbox drain, no WS SUB, no server fetch): `isUnhostedDrive`, `createDrive({ unhosted: true })`. It does **not** mean the data exists nowhere else: Cloud Vault backs such drives up and restores them on a new device, and WebRTC peer links and Iroh sync them between devices. Never call it "local-only" or "the only copy". In UI copy never show the word "unhosted"; a data-loss warning ("Only on this device") is shown only when it is literally true: unhosted AND no active Cloud Vault backup AND no paired device (a saved WebRTC peer link for this drive; Iroh peers are not counted because the known-peer list does not record which drives a node holds). See `planning/sync-onboarding-ux.md`.

### Design every feature for Cloud Vault drives

A drive kept in Cloud Vault, with no server behind it, is what a free
atomic.place account gets and the most common setup there. A feature that only
works on a hosted drive is broken for most people, so design for the drive
without a server first and treat a server as an extra. In code that drive is an
unhosted drive; Cloud Vault only adds an encrypted backup. It runs no code,
answers no queries and cannot read the data.

**What such a drive has:** the store and its local database (reads, queries,
search, file bytes), Loro, the person's own agent to sign with, peer sync while
two devices are open, and the account service for what it offers.
**What it does not have:** any `atomic-server` endpoint, class extenders and
other values a server computes, server plugins, background work while the app is
closed, or a public URL.

Before building a feature, and again in review:

1. Decide where it runs without a server. Prefer the store, the local database
   or code shared with the browser through WASM over a new endpoint. If only
   part needs a server (publishing, background runs, a public link), let the
   rest work without it.
2. Never call `store.getServerUrl()` for a drive without checking
   `driveHasServer(store, drive)` (`browser/data-browser/src/helpers/driveData.ts`)
   or, in the packages, `store.isUnhostedDrive` / `isUnhostedSubject`.
   `store.noServer` and `store.hasServer` do **not** answer this: they describe
   the Store, and on atomic.place the Store has a server URL that is only the
   app's own origin. A request there can return the app's HTML with status 200.
3. If a part really cannot work, say so before the person starts, in place and
   in plain words, not as an error after a click. Use `HostingHint` where hosting
   closes the gap. This is the fallback, not the design: when the main purpose
   of a feature needs a server, raise that with the owner before building it.
4. Test it on a drive made with `createDrive(name, { unhosted: true })`;
   `browser/e2e/tests/document-image.spec.ts` shows how. The `devDrive` that most
   e2e specs use is hosted, so a green suite says nothing about this case.
5. In the PR, say what the feature does on a Cloud Vault drive.

### Crates

- **`docs`** (`docs`) — Public-facing Atomic Data spec and product documentation. Describes how the protocol works, very important.
- **`planning`** (`planning/`) — Internal design notes and larger technical direction. Read `planning/README.md` and the relevant plan before broad architectural work.
- **`atomic_lib`** (`lib/`) — Core library powering atomic-server + WASM / OPFS browser storage.
- **`atomic-server`** (`server/`) — Actix-web HTTP/WS server. Uses `atomic_lib` (KV full-text search + optional LanceDB vector search).
- **`@tomic/lib`** (`browser/lib/`) — TypeScript client library, powering the other JS projects
- **`@tomic/react`** (`browser/react/`) — React hooks.
- **`data-browser`** (`browser/data-browser/`) — The web app (React + TipTap + Loro), feels similar to notion. See the related AGENTS.md
- **`flutter/`** — Cross-platform canvas app (Android/iOS/Web). Uses `flutter_rust_bridge` to call `atomic_lib`. See `flutter/README.md` and `flutter/AGENTS.md`.

### Data model

- **Resource** = property-value pairs with a Subject URL, backed by a Loro CRDT document.
- **Commit** = a signed mutation containing `loroUpdate` (base64 Loro binary).
- **Agent** = Ed25519 keypair, identified by `did:ad:agent:{publicKey}`.
- **Drive** = top-level container resource.

## Loro CRDT — How It Works

**Loro is the sole state management engine.** The old `set`/`remove`/`push` commit fields are deprecated and rejected by the server.

### Client side (TypeScript)

1. `resource.set(prop, value)` → writes to LoroDoc's `"properties"` map + sets `_dirty`
2. `resource.save()` → `exportLoroDelta()` → base64 → commit `loroUpdate` → sign → POST
3. Incoming WS commits: `execLoroUpdateCommit()` imports Loro binary into resource's LoroDoc, materializes properties into propvals

### Server side (Rust)

1. Commit arrives at `/commit`
2. `apply_changes()` imports `loroUpdate` into resource's LoroDoc
3. `import_update_with_diff()` computes add/remove atoms for search indexing
4. `loro_value_to_atomic_value_tagged()` materializes Loro values to Atomic `Value` types, using the `datatypes` map
5. Loro snapshot stored alongside PropVals for future merges

### Loro value serialization in the Map

The LoroDoc has two sibling root maps:

- **`properties`** — `property URL → value`. Loro primitives stored directly
  (strings, numbers, booleans); arrays as native `LoroList`s; objects as JSON strings.
- **`datatypes`** — sparse `property URL → tag`. Rust's `datatype_tag`
  and TypeScript's `datatypeTag` mark ambiguous values, including references,
  URL-shaped plain strings, Markdown and timestamps. On a typed write,
  replace or clear the previous tag to match the new value. Delete the tag
  when removing the property. When a browser lacks the property's schema,
  preserve the existing tag on a live value.

`loro_value_to_atomic_value_tagged()` uses the tag when its primitive shape
matches. For legacy untagged values and unrecognized tags it falls back to
`loro_value_to_atomic_value()`. See `planning/loro-source-of-truth.md`.

### Critical: always build on existing state

When editing a resource, load the existing Loro snapshot first, then edit on top. Creating a fresh LoroDoc for each edit causes LWW conflicts. The `CommitBuilder` on the server converts `set`/`remove` to Loro at sign time via `sign_at()`.

## Commit Structure

```json
{
  "https://atomicdata.dev/properties/subject": "did:ad:{genesis}",
  "https://atomicdata.dev/properties/signer": "did:ad:agent:{publicKey}",
  "https://atomicdata.dev/properties/loroUpdate": "base64...",
  "https://atomicdata.dev/properties/signature": "base64...",
  "https://atomicdata.dev/properties/createdAt": 1775504552928,
  "https://atomicdata.dev/properties/previousCommit": "did:ad:commit:{sig}",
  "https://atomicdata.dev/properties/isGenesis": true
}
```

- `loroUpdate` is a plain base64 string (not a `{type, data}` object)
- `set`, `push`, `remove` are **rejected** by the server
- Signature: deterministic JSON-AD (sorted keys, minified, no `@id`, no signature field)
- Genesis commits: `subject` excluded from signed bytes (derived from signature)

## Subject Type

`Subject` is an enum: `Internal` (`internal:/path`), `External` (`https://...`), `Did` (`did:ad:{genesis}`).

`Commit.subject` and `Commit.signer` are `Subject`, not `String`.

Equality is by URL string only — `drive_hint` and `subdomain` don't affect identity (custom `PartialEq`/`Hash`).

## WebSocket Protocol

Binary frames `[tag][payload]` (`lib/src/sync/protocol.rs`, mirrored in
`browser/lib/src/ws-v2.ts`; spec in `docs/src/websockets.md`):

| Frame                        | Direction | Purpose                                   |
| ---------------------------- | --------- | ----------------------------------------- |
| `AUTH (0x01)`                | C→S       | Auth, answered by `AUTH_OK` / `ERROR`     |
| `SUB (0x20)`                 | C→S       | Commit notifications for a drive/resource |
| `UPDATE (0x11)`              | S→C       | Applied commit (Loro delta or snapshot)   |
| `COMMIT (0x13)`              | C→S       | Persist a signed commit                   |
| `SYNC (0x30)` family         | Both      | Drive reconcile                           |
| `EPHEMERAL (0x40)`           | Both      | Edits in progress, cursors, presence      |
| `LORO_SYNC_SUBSCRIBE {json}` | C→S       | Text: register for a resource's ephemera  |
| `PRESENCE_SUBSCRIBE {json}`  | C→S       | Text: register for a drive's presence     |

**Pattern:** Subscribe to broadcast BEFORE sending a message that expects a response.

## Cryptography

Uses **ed25519-dalek** (pure Rust, WASM-compatible). Server keeps `ring` for TLS only.

## Resource (Rust)

```rust
pub struct Resource {
    propvals: PropVals,              // Read cache
    subject: Subject,
    commit: CommitBuilder,           // Legacy server-side
    loro: Option<AtomicLoroDoc>,     // CRDT doc, lazy
}
```

- `save()` — server-side (CommitBuilder → Loro → apply locally)
- `save_remote(store)` — client-side (propvals → Loro → export → sign → HTTP POST)
- `save_as_genesis(store)` — DID resource, subject = `did:ad:{signature}`

## Rich Text

TipTap + `loro-prosemirror` (`LoroSyncPlugin`, `LoroUndoPlugin`, `LoroEphemeralCursorPlugin`).
Real-time: `useLoroSync` hook → `EPHEMERAL` (kind `DOC`) over WebSocket.

## History Page

Loro OpLog time-travel: `doc.getAllChanges()` → sort → `doc.checkout(frontiers)` per version. Instant, no network round-trips.

## Iroh P2P Sync

Devices sync via [Iroh](https://iroh.computer) QUIC connections. The transport is in `lib/src/sync/`:

- **`peer.rs`** — Iroh endpoint, Router (must stay alive for incoming connections), persistent NodeID (secret key stored in redb), known peers list.
- **`engine.rs`** — Transport-agnostic sync engine. Compares Loro version vectors, computes diffs, imports snapshots. Used by both WS and Iroh.
- **`protocol.rs`** — Binary frame encoding: AUTH, SYNC, SYNC_DIFF, SYNC_PUSH, SYNC_OK, GET, UPDATE.

### Sync flow (QR pairing)

1. Both devices start Iroh (`peer::start()`) → get persistent NodeID, connect to n0 relay
2. Device A shows QR code containing `did:ad:node:<nodeId>`
3. Device B scans QR → calls `peer_sync(nodeId)` → `sync_drive_with_peer()`
4. B→A: AUTH, SYNC (with B's version vectors)
5. A→B: SYNC_DIFF (what to push/pull), SYNC_PUSH (A's data)
6. B→A: SYNC_PUSH (B's data for A's pull list)
7. Both devices now have each other's data

### Key details

- `peer.rs` keeps the `Router` and its endpoint alive in the `RUNNING` static from `peer::start()` until `peer::stop()`; dropping the `Router` stops incoming connections. A later `start()` opens a new endpoint under the same NodeID.
- After its final SYNC_PUSH the dialer keeps the stream for live mode and waits there for the responder's per-chunk `SYNC_OK` / `ERROR` before reporting the sync; a stream that ends before the exchange's last frame is an incomplete sync, not a success.
- Loro snapshots are stored in `Tree::LoroSnapshots` keyed by `Subject::pure_id()` (strips query params/drive hints).
- `collect_drive_subjects()` and `build_drive_vvs()` must use `pure_id()` consistently to match snapshot keys.

### Node identity

- `did:ad:node:<hex>` — URI format for Iroh NodeIDs, used in QR codes and UI.
- NodeIDs are persistent — derived from a secret key stored in redb (`Tree::PluginMeta`). Apps start with `peer::start_on(store, machine::fingerprint())`, so a store copied to another computer gets a new one; servers use `peer::start` and keep it (`lib/src/sync/node_key.rs`).
- Known peers are also stored in `Tree::PluginMeta` as a JSON array.

## Testing

When the user requests CI on DigitalOcean, read
[`docs/skills/atomic-do-ci/SKILL.md`](docs/skills/atomic-do-ci/SKILL.md). It points
to the repository runner, snapshot/cache procedure, ownership/deadline guards,
report/cost accounting and measured results. Check that the runner APIs match
the pinned source; old private benchmark scripts are historical evidence.

[`TESTING_COVERAGE.md`](./TESTING_COVERAGE.md) maps which flows are tested at
which layer, and — more usefully — which are not. Read it before deciding where
a new test belongs, and update it when you add one or discover a gap.

```
cargo test -p atomic_lib --features db-redb --lib # unit tests (needs the `db` feature)
cargo test -p atomic-server --lib
cargo test -p atomic-server --test sync          # integration test: real server, 2 agents, WS sync
cargo test -p atomic_lib --features "ws,iroh,discovery,db-redb" --lib -- sync::tests  # Iroh sync tests (incl. live sync)
cargo test -p atomic_lib --features "iroh,db-redb" --lib -- sync::iroh_e2e -- --test-threads=1  # Iroh e2e: bulk + live + folderId
cargo test -p atomic_lib --features db-redb,iroh --test identity_durability  # identity/peers survive an unclean kill
cargo test -p atomic_lib --features db-redb,iroh --test cross_process_sync   # two OS processes reconcile over Iroh
cargo test -p atomic-server --test it iroh_pairing  # two servers pair via POST /iroh-sync
cd wasm && wasm-pack test --node --test vault --test shell --test panic   # Cloud Vault, the agent shell and the panic hook through the WASM bindings (Dagger: `wasmTest`)
cargo test --manifest-path packages/atomic_sync_flutter/rust/Cargo.toml  # Flutter bridge (workspace-excluded, needs --manifest-path)
cargo test --manifest-path packages/atomic_kotlin/rust/Cargo.toml  # Kotlin/UniFFI binding (workspace-excluded); `cd packages/atomic_kotlin/jvm && gradle test` checks the generated Kotlin
node tools/flutter-i18n.mjs --check            # Flutter package translations (locales/*.po + translations.g.dart); without --check it updates them
cd browser/lib && pnpm test                      # JS unit tests
cd browser && pnpm run -r build                  # Full workspace build
cd browser && pnpm run test-e2e:light            # Playwright @smoke + @signin (light gate)
cd browser && pnpm run test-e2e                  # Full Playwright suite (batch / develop)
```

When you restart an `atomic-server` for tests, gate on `curl` returning HTTP
200, never on the port: redb's lock outlives the listening socket by several
seconds, so an immediate restart exits with "Database already open" and the
suite runs against nothing, failing in ways that look like product bugs. Retry
the spawn when the log says so, and give a fresh server about ten seconds
before the first spec.

`atomic_lib`'s unit tests need the `db` feature — `hierarchy.rs`'s test module
calls `Db::init_temp` and `test_utils::setup_test_env`, both gated behind it. So
`cargo test -p atomic_lib --no-default-features` does **not** compile; don't
reach for it. CI never trips on this because it tests the whole workspace at
once (`.dagger` `rustTest`), where `atomic-server`'s unconditional `atomic_lib`
dependency (`features = ["db-redb", ...]` in `server/Cargo.toml`) turns `db` on
via feature unification. `--lib` is load-bearing too: the `list_sled_trees`
example needs `sled`, which only `db-sled` provides.

## Cursor Cloud specific instructions

The startup update script only runs `pnpm install` (in `browser/`). Everything below is
already handled in the VM snapshot; these notes capture the non-obvious gotchas for
building/running the stack again after pulling changes.

### Run the server on the port the frontend is pointed at

`browser/data-browser/vite.config.ts` defaults `VITE_ATOMIC_SERVER_URL` and points the
Vite proxy at the same value, so the app and the proxy always agree with each other. The
server has to be started on that port too, which is 9883 by default:

```
/workspace/target/debug/atomic-server --port 9883            # subsequent runs
/workspace/target/debug/atomic-server --port 9883 --initialize   # first run / to reset the /setup invite
```

If the three disagree, the app silently repoints drives to a server that isn't listening
and auth/drive resolution fails. Then open `http://localhost:6747/app/dev-drive` for a
clean authenticated agent + drive.

A wrapper that runs its own node overrides the app's port by exporting
`VITE_ATOMIC_SERVER_URL` (vite prefers a `VITE_`-prefixed process variable over the env
files), and starts its node there instead. Check what the dev server printed before
assuming 9883.

### pnpm scripts need bash (`build:wasm` breaks under dash)

`data-browser`'s `build:wasm` uses `CARGO_ENCODED_RUSTFLAGS=$'--cfg\x1f...'` (bash ANSI-C
quoting). The VM's `/bin/sh` is `dash`, which doesn't understand `$'...'`, so pnpm scripts
must run under bash. This is configured once (persisted in `~/.config/pnpm/rc`):

```
pnpm config set script-shell /usr/bin/bash
```

If `pnpm build:wasm` ever fails with `error: multiple input filenames provided (... $--cfg\x1f...)`,
re-run that config command.

### WASM build is required before the frontend works

`browser/data-browser/public/wasm/{atomic_wasm.js,atomic_wasm_bg.wasm}` are git-ignored and
must be generated (needs the `wasm32-unknown-unknown` target, already installed):

```
pnpm --filter @tomic/data-browser build:wasm
```

Only re-run this when the `wasm/` or `lib/` Rust changes; it is not part of `pnpm start`.

This does *not* apply to `cargo run` in `server/`: `server/build.rs` also watches
`wasm/src` and `lib/src` (in addition to `browser/data-browser/src`, `browser/lib/src`,
`browser/react/src`, and a few config files) and reruns the JS/WASM build when any of
them are newer than `dist`. It's only the Vite dev server (`pnpm start`) that skips the
WASM build entirely, so a `wasm/` or `lib/` change there still needs
`pnpm --filter @tomic/data-browser build:wasm` run by hand.

### Running the frontend

`cd browser && pnpm start` runs `@tomic/lib` + `@tomic/react` (tsup watch) and the Vite dev
server (`:6747`) together. During `vite dev` you may see React Compiler warnings from
`oxc-transform-react` (try/catch, `finally`, ref-during-render, and similar
Rules of React violations). Those are non-fatal: the compiler skips
auto-memoizing that component and the app still serves and HMRs normally.

### Services summary

| Service | Dir | Dev command | Port |
| --- | --- | --- | --- |
| AtomicServer (Rust: HTTP/WS, redb, Loro sync) | `server/` | `cargo run -- --port 9885` | 9885 |
| Frontend (Vite) + `@tomic/lib`/`@tomic/react` watch | `browser/` | `pnpm start` | 6747 |
