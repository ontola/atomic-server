# Sync & Onboarding UX

> **Status:** Reference, not a build plan. The current cross-client model of what can reach what, the agreed language, the existing paths, where the logic lives and what is tested. Update it when a sync or onboarding screen changes; it has no "done".

How we talk about sync, what can actually reach what, and which paths exist.
Read this before changing any sync/onboarding screen in **any** client — the
same person meets several of them, and should not have to learn each one.

Applies to: the data-browser (browser tab), the data-browser in Tauri
(desktop/mobile), the Flutter canvas app, and atomic-server.

---

## 1. What can reach what

Most UX mistakes here come from getting this wrong. It is not symmetric.

| From → to | How | Hard constraint |
| --- | --- | --- |
| device ↔ device (either one always-on) | Iroh, by scanning a code — a node id needs no address, port or certificate | each side serves what the other's key **may read** (`check_read`), per subject |
| device → always-on device | Iroh, or a push over WS if you have its address | needs write rights there, signed as *your* agent |
| always-on device → device | WS subscribe + fetch | the device must know its address |
| browser tab ↔ browser tab | WebRTC peer link (`browser-peer-sync.ts`, a saved link per drive and agent), via the signaling service | both tabs open at the same time to exchange changes; the first download needs the inviter reachable; rights still decide |
| browser tab ↔ always-on device | WS subscribe + fetch, or a push | the device must be reachable from the browser |
| any device → Cloud Vault → new device | encrypted backup (`vaultAutoBackup.ts`), restored at sign-in (`restoreFromVault` in `openPrivateHome.ts`, `GettingStartedFlow`) | needs an account; only the account holder's key opens it; restores the last backup, not live changes |

A browser tab **is not a node** (it cannot be dialed, so Iroh pairing by node id
does not apply), but it is not a dead end: it carries a local database, can link
to other browsers over WebRTC, and gets its drive back from Cloud Vault.

Three consequences that keep being forgotten:

- **An always-on device is still a device.** It signs in as its own agent, but
  that decides nothing: rights do, per subject, on every transport
  (serverless-p2p Principle 2). It is a peer that happens never to sleep and
  that you do not carry. Peer sync used to refuse it — that refusal is gone,
  and with it the idea that a workspace needs HTTP to reach one.
- **A secret restores who you are, not what you have.** Signing in on a new
  device gets you an identity and an empty workspace. Something still has to
  carry the data.
- **Connecting another device is optional.** After trying available recovery,
  browser/Tauri sign-in opens a writable derived private home and offers a
  device/backup nudge. Creating that home does not mean old content was
  recovered. Foreign workspace links never synthesize a replacement. The
  Flutter login still uses `resume_app_session` and its needs-sync screen;
  it has no browser private-home materialization path yet.
- **Connecting is not pushing.** Connecting to a device fetches a workspace
  you lack; it never offers the one you have. A workspace made before you
  connected anywhere is only on the device that made it until something
  carries it: a push, a peer link, or an automatic Cloud Vault backup.

## 2. Language

The same concept has been called a server, a sync hub, a connection and a node
— in three clients. Pick one word and keep it.

| Say | Not | Why |
| --- | --- | --- |
| workspace | drive, store | "drive" is our schema's word, not a person's |
| your devices | peers, nodes | a node is an implementation detail |
| device; *always-on device*, or its address (`atomicserver.eu`) | server, hub, sync hub, node | a server is a device that never sleeps — three words for one thing taught three mental models |
| pairing code | envelope, node DID, `atomic://pair` URI | it is a code you scan |
| sync | replicate, reconcile, promote | one verb, whatever the transport |
| backup (Cloud Vault) | | backup is a form of sync: it carries the drive to another device. Say "backed up", not "synced" only where the distinction helps |
| *(nothing)* | local-only, unhosted | **Unhosted** is a code word: no server hosts the drive, so the store skips the server for it. It is not "the only copy". Never show the word; say what is true for the person: "Only on this device" (only when literally true, see below), "Backed up", "Synced with your phone" |

Rules of thumb:

- **Say what is confirmed for this drive.** Show a warning when no backup
  is confirmed. A missing backup or a disconnected peer alone cannot prove
  how many copies exist. An account can see another member's Cloud Vault
  without owning a recovery point itself.

- **Name what the person wants, not the mechanism.** "Where your data is",
  not "Sync hub URL". The address is the answer, not the concept.
- **Ask for plumbing only when there is plumbing to do.** Nothing that has no
  data yet should be asked where to sync it.
- **A dead end is not a question.** Do not offer a box to type into if no
  answer exists. "Connect the server your workspace lives on" asked a phone
  user to name something that had never existed; the answer was a code, three
  lines up the page.
- **Say where things are, plainly.** "This is `localhost:9883`, the always-on
  device this browser reads from — not the browser itself." Mechanism belongs
  in a footnote, never in the headline.
- **A state is not an error.** No device connected, unreachable, data
  elsewhere — these are normal, and read as normal.
- **An unreadable workspace has unknown sync and backup status.** A failed
  read does not establish that another device has the data. The browser's
  `syncSummary` reports the failed read; Flutter's device settings currently has
  no corresponding workspace-status summary, only connection controls and
  operation errors.

## 3. The paths

Every combination someone can actually get into. "Crosses by" is the only step
that moves data.

| Start | Then | Crosses by | Works today |
| --- | --- | --- | --- |
| new account in browser | mobile / desktop later | device connects the same address, fetches | ✅ |
| new account on Tauri desktop | browser later | desktop pushes workspace up, browser reads it | ✅ `promoteLocalDrive` |
| new account on Tauri desktop | Tauri mobile later | pairing code, either direction | ✅ |
| new account on Flutter mobile | Tauri desktop later | pairing code | ⚠️ untested across the two apps |
| new account on Flutter mobile | another Flutter mobile | pairing code | ✅ |
| new account on Flutter mobile | browser later | scan the browser's code — the always-on device it reads from — or push over WS | ✅ Iroh, or `syncDriveToServer` |
| new account anywhere | atomicserver.eu later | device pushes up, then everything reads from there | ⚠️ untested |
| new account in browser A | browser B, no machine in common | Cloud Vault: A backs up, B restores at sign-in | ✅ needs an account; restores the backup, not live changes |
| new account in browser A | browser B, no machine in common | WebRTC peer link, shared by invitation | ✅ both browsers open to exchange; offline edits reconcile when they meet |
| new account in browser A | browser B, no account, no link | **nothing crosses** | ❌ by design: no backup, no link, nothing to carry it |

The last row is the one to get right in copy, and it is narrower than it used
to be: two browsers cannot reach each other *unless* the person made a backup
(account) or a peer link. Do not tell someone "nothing crosses" before checking
those two.

## 4. Where the logic lives

Keep these in step. A change to one is usually a change to its twin.

| Concern | Browser | Flutter |
| --- | --- | --- |
| sync screen | `data-browser/src/components/Settings/SyncSettings.tsx` | `packages/atomic_sync_ui/lib/src/server_settings_section.dart` |
| settings shell | (same route) | `packages/atomic_sync_ui/lib/src/user_panel.dart` |
| onboarding, data elsewhere | `data-browser/src/views/getting-started/ConnectDeviceStep.tsx` | `flutter/lib/screens/login_screen.dart` |
| pairing code, show / scan | `components/PairingCode.tsx`, `ConnectToDeviceForm.tsx` (`ScanCodeButton`), shown by `ConnectDevice.tsx` | `flutter/lib/screens/pair_screen.dart` |
| pairing code, format | `browser/lib/src/pairing.ts` | `pair_screen.dart` (`_parsePairingUri`) |
| URL rules (scheme, local address) | `data-browser/src/helpers/serverUrl.ts` | `flutter/lib/atomic/server_url.dart` |
| what a machine says about itself | `data-browser/src/helpers/managedServer.ts` | `flutter/lib/atomic/server_info.dart` |
| browser peer sync (WebRTC rooms, handshake, reconcile) | `browser/lib/src/browser-peer-sync.ts`, `webrtc-transport.ts`, `data-browser/src/helpers/browserPeerSync.ts` | `lib/src/sync/webrtc/`, `lib/src/sync/webrtc_link.rs`, `desktop/src/peer_sync.rs`, `flutter/lib/atomic/peer_sync_host.dart`; see [`flutter-webrtc-peer.md`](./flutter-webrtc-peer.md) |

A FOSS node on a public address must not present **Create account** as if it
were an open host — that path calls `createDrive` and, under today's
`OpenPolicy`, stores the stranger's workspace. The proposed `/server` fields
and welcome branches live in
[`foss-public-host-mode.md`](./foss-public-host-mode.md). Localhost Create
account does not change.
| push a workspace up | `browser/lib/src/store.ts` (`promoteLocalDrive`) | `AtomicClient.syncDriveToServer` |

**Which servers the browser's Devices list shows.** `SyncSettings` renders every
origin in `serverURLStorage`'s known-servers list. Origins get in through
`setServer` (switching, Cloud Sync enrollment) and through `AppSettings`
registering the origin the app itself was served from — but only after
`/server` answers like a node (`isAtomicServer` in `managedServer.ts`). That
guard exists because of atomic-saas's shared app origin
(`app.atomicserver.eu`): it serves the SPA but is not an atomic-server, and
without the check it appeared on /sync as a phantom "always-on device" next to
the real node (`node1.atomicserver.eu`) — with a Switch action that would
point the store at a non-server. A failed check also removes the origin, so
entries registered blindly by older builds clean themselves up. Browser-only:
the Flutter app has no equivalent auto-registration.

Shared, and authoritative over all of the above:

- `lib/src/sync/peer.rs` — pairing, AUTH, and the rule that rights decide
- `lib/src/sync/replicate.rs` — `replicate_drive_to_remote`, the push
- `server/src/plugins/server_info.rs` — `/server`, what a machine says it is
- [`device-pairing.md`](./device-pairing.md) — the code's wire format
- [`unified-sync.md`](./unified-sync.md) — where the transports are heading

## 5. What is tested

| Level | Covers | Where |
| --- | --- | --- |
| Rust unit | pairing AUTH; a different agent syncs what it may read, is told why when it may read nothing, and pushing to an empty device is not a failure | `lib/src/sync/` |
| Rust integration | replication, a fresh client reading a replicated workspace | `server/tests/it/replicate.rs` |
| Rust integration | `/server`, `/drive-usage` | `server/src/tests.rs` |
| Dart unit | URL rules, pairing code parsing, signing parity with Rust | `flutter/test/atomic/` |
| Browser e2e | two servers, sync between them | `browser/e2e/` |
| Browser e2e | two tabs and two drives, one disconnected, with version checks on the server | `browser/e2e/tests/client-db-locks.spec.ts` |
| Browser e2e | a second upload, recovery in a fresh browser context and snapshot confirmation | `browser/e2e/tests/vault-backup-restore.spec.ts` with the local portal and S3-compatible storage |
| Native e2e | live profile updates on paired devices | `lib/src/sync/iroh_e2e.rs` |

A profile can travel with a checkpoint because the drive grants access to
that identity. It has no parent in the drive tree. A snapshot rollback only
reverts the drive and its contents. Live changes to your own profile follow
your personal drive even when a different drive is selected.

**How the original suite missed the flow it existed for.** Nine of the first ten Iroh e2e
tests were built on `setup_pair`, which loads *one agent's secret into both
devices*. The tenth used two agents and asserted that nothing crossed. So the
fixture itself encoded "peers are one person's devices" — the assumption the
identity gate was made of — and the entire two-account half of the space,
which is every flow involving an always-on device, had no test that could
fail. A test suite shaped by an assumption cannot question it.

The lesson is not "write more tests". It is: **a fixture is an assumption**.
When one setup function opens nine tests, read what it decided for them.

Gaps worth knowing, rather than rediscovering:

- **No test crosses two clients.** Every path in §3 is verified by hand. The
  Flutter↔Tauri pairing row has never been run at all.
- **No test measures the push direction from Dart.** The Rust side now covers
  "push to an empty device"; nothing above it does.
- **Dart signing is checked against Rust by golden vectors**
  (`lib/src/genesis_test_vectors.json`), not by a live handshake. That caught a
  real bug (base64 alphabet); it would not catch a header the server ignores.
- **The push path has no Dart-side test.** `syncDriveToServer` is covered by
  Rust replication tests underneath, and nothing above.

---

*If you change vocabulary or a flow here, change it in both clients and update
this table. A person moving from the phone to the laptop should not notice
they moved.*

## Cloud Server setup (2026-09-07)

The hosted browser now offers setup for existing portable drives on another
server. The source's `/replicate-drive` copies its complete data and verifies
receipt; the browser keeps its source connection and offers “Use Cloud Server”
only after that copy succeeds. Unhosted drives connect to the assigned node
before promotion. Enrollment alone is not a successful transfer: pending or
empty placements must not override the source on the next app launch.

The account portal hands setup to `/app/settings?section=sync&drive=…` (`/app/sync` redirects there), preserving the selected
drive. It shows hosting beside each drive and keeps unfinished setup actionable.
The confirmation explains that hosting is a readable copy, distinct from Vault.
Flutter has no equivalent managed-hosting setup action; its generic device
connections are unchanged. The browser's source-server path also applies to an
embedded node, but native runtime verification remains separate.

### Hosting consent and drive switcher (2026-09-07)

The hosting action explains Local, Vault and Server before an explicit “Agree
and enable Cloud Server” action. The paired control plane requires consent
version 1 and persists account, agent and server timestamp on the enrollment.
Existing records retain unknown consent; no consent is inferred from a drive
being present. Browser switcher rows carry compact service state labels, with
one Storage and hosting action for details. Unknown cloud status stays explicit.

### Plan steps and automatic hosting (2026-10-05)

The Sync page's account card is a header (atomic.place, email, recovery,
Manage account) over "Your plan": Cloud Vault, then Cloud Server, both drawn
by the same `ServiceRow` (`components/Cloud/ServiceRow.tsx`): name and a
Current / Included / Offered badge, one fixed tagline, selling points while
off, one status line with a coloured dot, a `details` slot, then actions,
primary first. Cloud Server is the step up and includes Cloud Vault. The
managed node itself is listed under Devices with every other server.

There is no "Finish setup". A drive with a paid plan (`source: stripe` from
`/api/billing/subscription`), or one already enrolled, enrolls and switches by
itself and shows "Moving…"; a failure shows the reason and Try again. Consent
is asked only for a plan nobody bought (`source: grant`, or no `source` from an
older control plane), because hosting stores a readable copy. The checkout is
where a buyer agrees to that. Flutter has no plan UI, so nothing changes there.

## Desktop workspace discovery (2026-09-08)

A restored Tauri identity now inspects its personal drive's PKARR peer before
asking the user to fetch. The inspection authenticates, reads only the drive
resource to check access, and discards the snapshot. It imports no data and
creates no remembered pairing. A successful result names the device from HELLO;
only “Fetch workspace” starts sync, followed by a fresh local readability check.
An address can supply a node ID when PKARR discovery fails. Device names are
self-reported display labels, never identity or authorization evidence.

Flutter already attempts PKARR through `syncConnectivityNow`; its automatic
fetch behavior is unchanged in this desktop debugging change. The new shared
Rust inspection is available for a future matching confirmation step there.

## A pairing code from a link is confirmed first (2026-12-09)

Pairing with a node lets it sync the drive this device is on, so a node ID
that this device did not choose itself never starts a sync.

- **From outside the app** (a tapped `did:ad:node:` / `atomic:node:` /
  `atomic://pair` link, an Android intent, a code scanned by the system
  camera): the code only fills in a confirm step. It shows the start of the
  node ID ("Pair with 0f1e2d3c4b5a…?") and what the node will reach ("It can
  read and change <drive name>"), and dials only after **Pair**. Cancel
  dials nothing and remembers nothing. From a link only the node ID is used:
  it does not adopt a drive or add a server.
- **Inside the app** (the camera on the pairing screen, a code pasted into
  "Paste node ID" / "Add a device" and sent with its button): no second
  question. Opening that screen and scanning, or pressing Connect, is the
  choice.
- Web and desktop: `PairingLinkHandler.tsx` shows `ConfirmationDialog` for a
  link the shell forwarded (`DeepLinkSource` `external` in
  `helpers/deepLinkQueue.ts`); `deliverDeepLink` marks an in-app code
  `in-app`. Flutter: `PairScreen(initialNodeId:)` shows the confirm step
  unless `nodeIdEntered` is set (the login screen's paste dialog).
- A link in a chat message leaves the app only as `http`, `https`, `mailto`
  or `tel` (`launchableLink` in `packages/atomic_chat`), so a message cannot
  hand a pairing code to the OS.

### Account recovery after code sign-in

The browser/Tauri Account recovery card offers recovery-code unlock independently of passkeys, including after a WebAuthn failure. A portal session plus the existing recovery code can add a passkey without replacing the code or older passkeys. Each passkey uses its own PRF salt. Flutter has no corresponding envelope-management card yet.

**Check recovery** (`RecoveryCheck.tsx`, under Account recovery) lets a person
test the secret they saved. It is compared in the browser with the signed-in
agent and dropped; only the date of the last check that passed is kept, per
agent, in this browser. There is no reminder: we do not prompt for it. The
signup check (`NewIdentitySection`) uses the same form and comparison, but does
not count as a check, because the secret can still be on the clipboard then.
Flutter has neither: its Get started makes an identity without a verify step.

### One set of account sign-in options

Every screen that signs in to the account (the portal's sign-in page and its
homepage panel, the app's sign-in and restore steps) renders the same
`AccountSignIn` from `@tomic/service-ui`: Google, passkey, email link. The app
adds only what the portal cannot do, pasting an agent secret. Builds that cannot
hold the account cookie (native apps, a self-hosted origin) show the email link,
so someone new can just leave an address, and one button, "Sign in with
atomic.place", for every other way in. Both open the system browser with a
device-link code. Flutter has no account sign-in yet.

Signing in to the app with a secret also signs in to the account that identity
is linked to (`signInAccountWithAgent`, `POST /api/auth/agent`; only a proven
agent link counts). The desktop and Android apps ask for the session as a token
(`bearer=true`) and keep it like a device link's. No link: the account stays
signed out, without an error. The Sync page's account row opens the same
sign-in dialog (`openSaveWorkDialog('sign-in')`) rather than a form of its own.
That dialog first tries the identity in use (`signInWithIdentity`) and only
opens when that did not sign in. After a verified "no account" it offers no
secret field for that same identity; another secret, the QR code and adding a
server are under "Advanced". When the service gave no answer it says so.

What the app says about the account comes from one hook, `useAccountState`:
checking, signed in, a known account without a session ("Sign in again"), not
reachable, or none. Do not read the session or the local binding for display
anywhere else, or two places can contradict each other.

### Registering a Get started identity (2026-12-04)

A "Get started" identity is a real key, stored non-extractable, so its secret
exists in plaintext only at creation. `startLocalIdentity` therefore keeps a
sealed copy (`keepSecretForBackup` in `agentStorage.ts`). When the person
registers from Save your work, the email goes with a proof of that identity, so
the account links it and the mailed link shows "Your account is ready" instead
of starting a second identity. Once the reconcile gate has linked the identity
it stores the account's backup (`ensureAccountBackup`) and removes the sealed
copy. Without that backup a later sign-in has nothing to unlock. Identities made
before this change have no sealed copy; the gate reports them and does nothing
else. The desktop and Android apps run the same gate, but their registration
(device link, bearer token) is not verified end to end; the Flutter app has no
account registration yet.

## Shared Flutter settings package

`packages/atomic_sync_ui` now owns the Canvas settings and Devices widgets.
Canvas delegates storage and transport through `flutter/lib/atomic/settings_backend.dart`.
Atomic Audio can provide its own adapter without copying the dialog. The browser
SyncSettings remains the visual/wording twin; this extraction changes no browser
behavior. Pairing and authentication screens remain host-owned for now.

## Sync page layout (2026-10-08)

Top to bottom: a **sync problem banner** (only when something is wrong), the
account card, then Devices, then one **Connect a device** section, then
Developer.

- **Plan rows share one `details` slot.** Both rows draw usage with
  `UsageMeter` (bar plus "X MB of Y GB"). When Cloud Server is the current
  service, the Cloud Vault row ("Included") shows no bar and no quota, only
  "N objects · X MB backed up" and a muted note that the backup is part of the
  Cloud Server plan: the vault's allowance there is a Cloud Server entitlement
  (50 GiB, against 100 MB for free Cloud Vault), and quoting it on the vault
  row reads as the vault's own limit. The bar returns at 90% of the quota even
  when included. Cloud Vault shows only **Back up now** as a
  button; restore, the backup file, turning off and **Manage storage** sit in
  its **More options** menu (the apps on their own node have no restore there:
  they get other devices' changes by themselves). Manage storage opens a
  **dialog** (`VaultStorage`), not a nested card: one stacked bar (Snapshots,
  Change history, Files and images, Other) sized by bytes, a legend with count
  and size per item ("Snapshots · 3 · 21 MB"), and, when the control plane sends
  the optional `history` field, a short list of why change history remains
  (newest change pack of each device, changes no snapshot covers yet, the undo
  window, and what can be freed now). A snapshot counts `checkpoint` objects;
  `checkpoint_image` objects are chunks of a snapshot and only add to its size.
  Actions: one primary **Compress history** (fresh snapshot, then free what it
  covers) and a separate destructive **Discard history…** behind a confirmation.
  The dialog also lets a person manage storage by hand, each part only when the
  control plane sends it (old servers keep the dialog above, without these):
  a **Snapshots** list (date, size, **Delete**; the latest says "Always kept"
  and has no button; with only the latest it says older snapshots are removed
  automatically) from `snapshots`, and a **Devices** list from
  `history.devices` (first 8 characters of the device key, "This device" when
  it matches, size, last activity, **Remove history…**). Removing a device's
  history is confirmed and says that edits only that device made and never
  synced elsewhere are lost, and that the workspace is not touched. Compress and
  Discard cannot free another device's history, because a snapshot only covers
  the devices its author imported; the device rows are the way to remove it.
  The Flutter app keeps the backups the account has going, and starts one only
  when its switch is turned on, or for a drive made in the app while the private
  drive is backed up; files wait for wifi (`vault_backup_host.dart`,
  `VaultBackupRows`). It has no storage view yet, so it
  has no twin for this dialog. Cloud Server, once on, shows
  `CloudServerDetails`: the usage meter with "(see where space goes)", a line
  "N resources · Synced <ago>", and the drive's web address
  (`DriveAddress`, backed by `helpers/managed/aliases.ts` against the portal's
  `/api/aliases`: reserve, rename, release, debounced availability check,
  "Setting up" until a node confirms). Control plane routes that do not exist
  yet (HTML or 404) become one plain sentence, never a parse error.
- **Devices.** The managed node is a bordered card like "This device" and every
  other server: title, status pill, Disconnect. Usage and the address live on
  its plan row, not on the device card.
- **Connect a device** (`components/ConnectDevice.tsx`) always renders below the
  device list, as one card of two halves. "Show this device" (QR and copyable
  code) keeps its old gating: a peer node, or a server that is not
  mid-hosting. "Add a device" is one input that takes a pairing code (handed
  to `deliverDeepLink`, native only) or a server address (added as before);
  `helpers/connectInput.ts` decides which. A browser tab cannot take a code,
  so there the half is "Connect a server" (address only, no mention of codes)
  and a pasted code answers "Open the Atomic app on that device to pair it". A Scan button shows on
  mobile Tauri. `focusConnectDevice()` is the one way other screens lead here.
- **Sync problem banner** (`components/SyncProblemBanner.tsx`, wording in
  `helpers/syncProblem.ts`). The sidebar's warning icon links to it
  (`/app/settings?section=sync#sync-problem`). It separates *ours* (unexpected errors, commits
  that keep failing: "a problem on our side", Try again, reported to Sentry
  once) from *yours* (the server does not hold the workspace: Connect a device
  or turn off server sync; no write access; plan full: storage) and plain
  connection loss (Try again). A commit that keeps failing is reported by the
  outbox (`reportRepeatedCommitFailures`); the page reports only what that does
  not cover (`reportSyncProblem`). Flutter has no equivalent banner.

## Server per drive, and atomic.place, on the Flutter User page (2026-12-24)

Two groups (`ServerSettingsSection`). **Server for {drive}**: the edits of a
drive go to its own server (`Outbox::drive_server`). **Your devices**: paired
devices belong to this device, for all drives.

- **"In use" is the server of the open drive** (`driveServer`), which need not be
  the connected one (`activeServer`). None recorded: said, and nothing is in
  use. Recorded but not connected: "Not connected", with "Connect".
- **There is one server session.** A drive kept on another server than the
  connected one does not sync through it. So opening a drive connects to its
  server: `AtomicClient.setActiveDrive`, which every switch goes through, calls
  `connectDriveServer` (`flutter/lib/atomic/drive_server.dart`) in the
  background. No recorded server changes nothing; one that cannot be reached
  leaves the old session, and stays the server of the drive. A start resumes on
  the drive's own server too (`resume_origin`).
- **Everything that opens a session waits its turn** (`oneSessionAtATime`), and
  then checks that the drive it was asked for is still open: the bridge always
  works on the active drive.
- Connecting for a drive is no pick by the person. `AtomicSession` remembers
  which servers were picked (`atomic_picked_servers`), so going to another drive
  and back keeps `atomic_server_chosen` right.
- Switching a server moves only the open drive. Other drives on the old server
  wait until they are opened; the card says so when there are any.

The hosted service is one card, first in the group, however many of its
addresses the device knows. Every other server is captioned "Self-hosted".
`AtomicServerBackend.hostingProvider` turns this on; an app without it (Medical,
Buildings) keeps the plain list.

- **Whose server is it.** By address only (`belongsToProvider`: https, on the
  portal's host or a subdomain), or because the linked account names it. Never
  by the server's own `/server` answer: the list also shows servers from public
  pkarr records, and any of them can claim to be atomic.place.
- **Hosted, not in use:** accent border, "Recommended", and the one primary
  button "Switch to atomic.place". An enrollment without data yet counts, and so
  does a node of it that proved to hold the drive (somebody else's drive, which
  is in no enrollment here).
- **Not hosted:** says so up front, with "Set up on atomic.place" (not on iOS),
  which opens the portal. No price, no switch.
- **Unknown** (no account linked, portal unreachable): the switch when a node of
  it is known, else no card.
- **Switching** (`flutter/lib/atomic/move_drive.dart`): nothing changes when
  the node does not answer. A node that lacks the drive gets all of it first
  (`syncDriveToServer`, verified) and is then connected to. On a failure the
  server that was in use is opened again with its previous `chosen` flag. Only
  when the drive is already verified on the node and the old server cannot take
  it back, the node stays in use.
- "Switch to this" on a self-hosted server connects to it, also when it lacks
  the drive. The drive then keeps its server until "Sync drive here", on the
  connected server, puts it there.
- **Old address.** `https://node1.atomicserver.eu` is `https://node1.atomic.place`
  (`publicNodeOrigin` in `flutter/lib/atomic/node_origin.dart`,
  `public_node_origin` in `lib/src/sync/outbox.rs`, `discoverHomeServer.ts`).
  Dart maps what it saves and reads; the outbox maps stored rows and incoming
  origins, or a drive chosen under the old name would refuse the new one.

## This device, data per device, Sync styling (2026-10-20)

Flutter Sync screen (`flutter/lib/screens/sync_screen.dart`,
`this_device_card.dart`; shared pieces in `packages/atomic_sync_ui/lib/src/sync_widgets.dart`).

- **This device** shows: name (tap renames), platform and CPU, engine version,
  Online/Offline, device id and identity (shortened, tap copies), data stored
  here (total, resources, files), store size on disk, one row per workspace
  (size, resources, share bar, biggest first), synced-with count, last sync,
  devices connected now. Source: bridge `store_stats()` (host
  `atomic_lib::host::store_stats`, counted on the async pool, cached 30 s in
  `AppSettingsBackend`) and `device_info()`. Free disk space and the Android
  model are not shown: no plugin for them is a dependency yet.
- **How each drive syncs** (2026-12-24): the row of the drive in use and the
  "Other drives" section say it in one line. Source: `atomic_lib::host::drive_sync`,
  fed by the Iroh dial and accept side and the server catch-up, through the
  bridge's `background_activity().drives`. "Can't reach" and "did not finish"
  only follow a real attempt that failed with no success since it began, or a
  side that said nothing for 130 s. Not fed yet: WebRTC peer links. The
  data-browser twin has no such lines.
- **Style tokens** (`SyncGap`, `SyncText`, `SyncTone`, `SyncCard`, `SyncSection`,
  `KeyValueRow`, `SyncRow`, `StatusChip`, `SyncActionButton`): 4/8/12/16/24
  spacing; 15 sp section header, 14 body, 13 caption, 12 chip, 20 title; cards
  `bg1` + 1 dp `bg2` border, 12 dp radius, no shadow; 48 dp rows and buttons;
  tone hues equal `ToastPalette` (test: `sync_tone_test.dart`). The data-browser
  twin has not been restyled.
- **Pairing camera** (`scanner_frame.dart`): preview at the camera's aspect
  ratio, portrait on a portrait screen.

### Flutter drive picker

The drive header, the Home menu, the Drives panel’s full list and the profile
all open the same sidebar view. On a phone it fills the screen above the bar.
Hold the drive title or selector to switch to a recent drive, list all drives,
start typing in search, or create a drive. Standalone settings panels without
the app shell retain their own picker.

The current drive has a check mark. A row changes the current drive. Its menu
can open the drive page or remove the drive from the list. A confirmation
shows the exact drive address. The private drive always stays listed. Switch
away from the active drive before removing it. The host queues signed edits
to the private drive and legacy agent lists and clears this device’s opened
entry. The drive, resources and backups stay intact.

### Where a drive lives

| Configuration | What is stored | Evidence the app uses |
| --- | --- | --- |
| Cloud Server on atomic.place | The managed server can read and serve the drive. The browser may cache part of it. | Per-drive enrollment and data reported by the provider |
| Self-hosted Atomic Server | A server chosen for this drive can read and serve it. | A verified drive host or an explicit route, independent of the current selection |
| Cloud Vault | The client encrypts a copy for cloud storage. Locally edited documents still need to be uploaded. | Enrollment and the last confirmed upload for the drive, with the owner shown separately |
| Local storage | This device stores the drive. Optional peer links can sync it with other devices. | Local database availability and drive-specific peer activity |

Vault and peer sync can coexist with either kind of hosting. An upload
confirms that data reached Vault. On a fresh browser, sign-in restores the
latest available history. Choosing an older snapshot rolls that drive back
and moves newer items to Trash. The recovery test exercises both operations
against a local account service and S3-compatible storage.

A list on a local drive waits for the local index, even while a different
drive has a server connection. On a self-hosted site without browser storage
support, the server must acknowledge the save. Changing account or server
while connecting cancels that attempt.

A queued edit belongs to one drive, and the drive decides where it goes.
`Store.routeOf` looks that up when the edit is sent: nowhere (a local drive),
a server, or not known yet. When a trusted source gives the drive another
server, its waiting edits follow and what the previous server refused is
forgotten. An edit also records the server its drive had when it was made.
That is used only while the drive has no known server, so choosing another
server cannot redirect the edit. Edits from older builds without a drive get
it from the stored documents when the local database attaches. What cannot be
sent shows on the Sync page with the reason: another server, no known server,
or no drive.

Local choices are shared between tabs. Moving a drive to a server keeps it
local until that server confirms every version and has every attachment. The
app asks the server for each file by hash and uploads what it still lacks,
without a time limit per file. A slow or missing file means "not confirmed
yet"; a refused file, such as one that is too large, ends the attempt with
that reason. Disconnecting checks the downloaded copy and the pending work of
that drive. A server that refuses the drive cannot supply an inventory. The
client can verify only its own root and pending edits in that case, and drops
queued deletes, which are already applied here.

Turning Cloud Vault off on a device also ends the enrollment. An active
enrollment later does not lift that choice: until atomic-saas#378 is live,
another device can create one without a click. It only confirms a choice to
turn backup on that v0.41.5 or v0.41.6 stored without the account. A
self-hosted app without any choice stored on the device waits for a click on
"Turn on".

### Where a new drive goes

`helpers/newDrivePlaces.ts` is the one place that decides this for the web app,
the desktop app and the page the Flutter app opens for a new drive. The places
are this device (a browser: unhosted; desktop: the embedded node; Flutter: the
app's own store) and every known server that is open and takes new drives. A
managed node is never offered: it refuses drives that are not enrolled.

The first choice is the last one the person made, if still possible. Without
one: this device on desktop and in Flutter, else the server that serves the
app, else this device. The server of the drive that is open plays no part. With
one possible place nothing is asked, unless the expected server gave no answer.

`cloud` is Cloud Server that still has to be turned on. It is offered where the
app works with an account service (`hasManagedApi`, signed in or not) and that
service names a price. The drive is made on this device and its Sync page opens;
the choice itself enrolls nothing. `autoEnroll` there only runs for a drive with
its own enrollment or its own paid plan, which a new drive never has.

The Flutter app's page asks the app for its servers (`newDriveServers`) and has
it copy the new drive (`putDriveOnServer`, `new_drive_server.dart`). An app that
does not know these calls keeps the drive on the device. When the copy fails the
drive stays on the device and the page says so. The app talks to one server at a
time, so later changes to a drive on another one wait until the person switches.
Cloud Server is not offered there: the app has no screen with its price.

`createDrive({ server })` sends the drive to the chosen server without switching
the store. That server has to accept it before the drive is listed.
Desktop remembers such a drive's server in `desktopDrive.ts`. Automatic drives
(welcome, personal, dev) and Flutter's native "New drive" in `atomic_sync_ui`
do not ask; the latter always creates on the device.

### Native drive destinations

Flutter keeps the active drive and recent drives per identity in the local
database. New drives start with read and write access for their owner.
The sync screen looks up Cloud Vault and Cloud Server independently for that
drive. A failed lookup shows “Status unavailable”. An enrollment for a
different drive cannot select this drive's server.

The native outbox records the owning drive at write time, including before
a delete. Which server that drive has is looked up when sending. A WebSocket
connection must first fetch the drive from its server. Other servers and peer
acknowledgements cannot clear writes owed to that server. A drive without a
server can deliver pending writes to a paired device with read access for that
drive. Pairing alone does not establish a complete backup.

The server is remembered per account and drive, with how it was named
(`Outbox::may_serve`: `chosen` or found). Who may replace it:

- The person ("Switch to this", `node.connect`): for the active drive. The
  other drives stay where they are, also when the picked server has a copy of
  them. A server with a new address takes one switch per drive.
- The account, when it says where it hosts the active drive: for that drive.
- "Sync drive here": for the drive it has uploaded completely.
- A server the app only found (discovery, a saved guess, a reconnect) is
  recorded as found. It may replace another found server, never a chosen one.

A switch that fails is returned to the caller and shown in the Devices list.
A drive the picked server lacks keeps its server; the connection stays open so
that "Sync drive here" can put it there.

When a drive changes server, edits the old server refused are tried again on
the new one, and the drive is compared once with the new server
(`compare_moved`), so edits the old server had accepted get there too. Deletes
the old server had accepted are not passed on.

Someone can share one document of a drive the guest cannot read. The server
that serves the document is then recorded, as found, for the drive the document
names, if that drive has no server yet. A document cannot do this for a drive this device holds: that drive is
confirmed by its own fetch.

Edits that wait are named in the sync status: refused by the server, waiting
for a server that is not connected, without a server, or without a known drive
(an old queued delete). A new drive has no server until "Sync drive here"
uploads it; the status says so.

Between devices, one that proved this account's own agent gets every drive of
the account. A device of someone else gets the drives followed on its link, and
of those only what its agent may read. A pairing from before the drive list
counts as unknown, so automatic sync still tries it.

### Drive list loading

The picker and drive settings show “Loading drives…” while reading the list
and the shared sync status while a sync can add entries. Keep search and any
available rows usable. Hold back empty results and starter content until the
relevant work settles. An offline device can still show its local drives.

Flutter watches the host's `sync` and `drives` jobs and reads the list again
when the last job finishes. A failed list read offers a retry. Web and
desktop wait for both the private drive and its saved list. They track
WebSocket sync per drive, desktop pairing and manual sync, and Cloud Vault
restores. Background reconnects inside the native daemon have no webview
event. Ordinary saves and avatar loads do not start a drive spinner.

On the web and desktop one hook, `useSyncActivity`
(`components/SideBar/syncStatus.tsx`), combines the store's status, the
transfers in `helpers/driveTransfers.ts` and a local database that another tab
holds. Every place shows it through `SyncStatusLink`
(`components/SideBar/SyncStatusLink.tsx`): the same icon, words and colours, as
a row in the sidebar, a line in the drive menu or on a page, or only the icon at
the bottom of the sidebar. It links to the Sync settings, where the counts, the
progress and the failures with “Try again” are. The Flutter app does not have this
summary yet.

### Background sync on the phone (2026-12-03)

The Flutter app registers one periodic task (`flutter/lib/atomic/background_sync.dart`,
`workmanager`: Android WorkManager every 15 minutes with a network and
battery-not-low constraint, iOS `BGAppRefreshTask` at the OS's pace) that opens
the store, resumes the saved session, waits until the host reports no
background jobs for 2 s (at most 20 s, 25 s on iOS) and flushes; no sync code
of its own. The outbox drains in a task `resume_app_session` spawns that the
host does not count as a job, so the quiet window is the time it gets; exposing
an awaitable drain is a follow-up. The switch (`background_sync_enabled`, on by
default) lives on the User page. Follow-up: the iOS Keychain item has default
accessibility, so a run while the phone is locked cannot read the secret and
skips; store it `first_unlock` and migrate, tested on a device.

### TODO: how much of my data a paired device holds

The Devices list shows, per paired device, when it last synced. It cannot show
how much of the person's data that device holds: nothing in the protocol says.
The card says "Data size unknown" instead of guessing.

- [ ] Let a peer report its `store_stats` (resources and bytes per drive, the
  same JSON `store_stats()` returns) in the Iroh handshake / the `SYNC` reply,
  and store the last report next to `last_synced` in `KnownPeer`
  (`lib/src/sync/peer.rs`). The report is only the peer's own claim about its
  own store, shown as such ("as of 2 h ago"); it grants nothing.
- [ ] Then show it in the peer card and per drive ("holds 3.1 MB of Team").
- [ ] Same for always-on servers: `driveUsage` already gives the server's side.

## Sending your identity to a device (`/app/send-identity`)

- The confirm card names who asks: the requesting site when the account service recorded one, otherwise "an app that did not say where it runs". It states that continuing hands over the secret key.
- One press is not enough. The backup is opened with a passkey, a recovery code or the secret; the account alone does not open it here. A backup that has only the account wrapper asks for the code the device shows.
- A session that came from a device link may not look up or approve a code. The page then says so and links to the account service's own `/link?code=…`, to be opened in a browser that is signed in there.
- When the account's sign-in is too old to open the backup (`fresh_sign_in_required`), the page asks for a new sign-in instead of trying the same session again. After a mailed link, `AccountSignInPanel` waits until `/api/me` reports `fresh_sign_in: true` (services that do not report it behave as before).
- The Flutter twin of this screen does not have these changes yet.

### Flutter email sign-in

On a fresh install, Sign in lets the person request an email directly from
the portal. Android opens the HTTPS sign-in link in the app. If the browser
gets it first, the portal offers Open Android app before using the link.
After account confirmation Flutter recovers the identity and opens its drive.
An account without assisted recovery still needs its secret. Browser pairing
remains available as a separate sign-in method.

### The code in the sign-in email (2026-12-26)

The sign-in email has a 6-digit code next to the link: 10 minutes, one use, and
only usable where the email was asked for. A client asks for it with
`code: true` in `POST /api/signup`; the answer then has a `code_request`. That
is a secret: with the code it opens a session, so it stays in memory and is
never logged or stored. `POST /api/login/code` takes both and answers like
`POST /api/login`: 401 is a wrong code (try again), 410 a code that is no use
anymore (ask for a new email). A service that knows no codes sends no
`code_request`, and the screen shows only the link text.

- **Web** (`AccountSignInPanel`): the field is `EmailCodeForm` from
  `@tomic/service-ui`, which the portal uses too. The poll for the link keeps
  running next to it; whichever finds the session first continues, once.
  `AccountSignInViaBrowser` is unchanged: the portal page it opens has the field.
- **Flutter login screen** (`EmailCodeField`): the code signs in through
  `AccountStore.redeemEmailCode` and `finishEmailSignIn`, as an opened link
  does. Another address drops the request. Asking for a code is opt-in:
  `requestEmailCode`. `requestEmailSignIn`, for an app without a field, mails
  only a link.
- **Flutter AI sign-up** (`signUpWithAgent`) mails only a link.

### When only the portal may mail the link (2026-12-22)

The account service checks for bots before it mails a sign-in link. Its own
page shows the check; the apps cannot. Without one, new addresses share a small
budget, and once that is used up `POST /api/signup` answers 429 with
`code: "bot_check_required"`. On that code, and no other, sign-in goes on in the
browser with the address filled in, and the app continues by itself. Every other
refusal shows the service's text.

- **Web** (`AccountSignInPanel`, shared-cookie origins): opens the portal's
  `/link?via=email&email=…` without a code, which only signs in, and keeps
  polling for the session. A link to that page stays on screen, because the
  window opens after a request and may be blocked. The identity here is not
  sent along or replaced: once the session is here, `IdentityReconcileGate`
  links it to the account and backs it up. If the mailed link opens in the same
  browser, `from_portal` keeps the held identity too. `AccountSignInViaBrowser`
  never asked for the mail itself and is unchanged.
- **Flutter login screen**: `requestEmailSignIn` throws `AtomicBotCheckRequired`
  and the device-link dialog opens
  `/link?code=…&via=email&email=…`. It asks for approval of the code, not
  for an identity (`handback`). A mailed link that opens in the app closes the
  dialog. An account without a backup still needs its secret, as with the mail.
- **Flutter AI sign-up**: only shows the text. The mail it asks for carries a
  proof that links this device's identity; a device link has none, so the
  account would get another identity.

### Flutter: the account says where the drives are (2026-12-13)

An account sign-in on Android (Play internal testing) showed one drive and
was connected to `atomicdata.dev`. The handback names the drive the browser
had open, not the personal drive; the session had no server, so the
needs-sync screen asked pkarr, took the first server that verified that
drive's genesis (`HomeServerDiscovery.discover`), and saved it as the active
server (since 2026-12-28 it asks first, see below). The personal drive, the list of all the others, was never fetched,
so `list_drives` named only the open drive.

- **The account first, then pkarr.** `hostedDriveOrigin`
  (`packages/atomic_sync_ui/lib/src/account/hosted_drive.dart`) is the twin
  of `resolveHostedDriveOrigin` in `reconcile.ts`: an enrollment that is
  `Active` or `Error` and holds data, matched by drive (either scheme). With
  no match, it answers only when all the account's hosted drives are on one
  node. The account sign-in (`_signInWithAccount`), the needs-sync screen and
  every cold start ask it (5 s bound, never throws), before pkarr.
- **Found or chosen.** `AtomicSession` keeps `atomic_server_chosen`. A server
  picked in the server settings, or removing the one in use, is chosen; a
  server the account, pkarr or a known-server lookup found is not. Only a
  found server gives way to the account's answer
  (`shouldAdoptHostedServer`, `AtomicClient.adoptAccountServer`); a missing
  flag (installs from before) counts as found, which is how they heal. The
  move is saved only after the new server sent the drive in use
  (`connect_home_server`); otherwise the previous server is opened again.
- **The personal drive comes first.** `follow_listed_drives` fetches the
  personal drive before the others when it is missing (`drives_to_fetch`),
  from the connected server, then paired devices and pkarr, and lists again
  once it is here. The drive from the handback stays the one in use: it is
  where the person was working, and the switcher now has the rest.
- Same principle as the desktop fix (PR #2920): automatic repoints are
  stored as inferred, a hand-picked server wins.

### Agree to a server before it is used (2026-12-28)

A server that only a drive's public record names, and that this device does
not know, is only connected to at its web address after the person agrees
(`agreeToDriveServer.ts`).
That goes for a refused drive, signing in with a key and opening a drive in the
desktop app. Known is a server this device used, or one the account service
named. "Not now" is remembered per person, drive and server. Signing in with
the key again asks again, and so does the Sync page.

At sign-in the desktop app asks last (`connectDesktopRecordedHome`): first the
copy on the computer, the account's own list and Cloud Vault, since such a server
can have an older copy than the backup. When the account service gives no
answer, it asks before the screen with "Try again".

After "Not now" no empty personal drive is made, on the web and in the desktop
app, when nothing else has the drive. That would hide that the real one exists.
Known limits: after a yes the person can see an older copy than the backup, and
making a drive or accepting an invite still makes a personal drive.

Flutter follows the same rule with the same words (`agree_to_drive_server.dart`,
`drive_server_question.dart`), on the needs-sync screen:

- Known is a server in `AtomicSession.knownServers`, or the one the account names.
  Lists from earlier versions can also hold servers that were only found; they
  cannot be told apart and stay known.
- After "Not now" the device search goes on, among own and paired devices only
  (`first_transfer::only_from_own`). That also goes for the other drives of the
  account whose public record names that server (`set_declined_servers`). A cold start does not ask again;
  signing in and "Try again" do, since that screen has no other way back.
- The question ends when the screen is left or another account comes in.
- The Sync page shows a server that the record names as "not in use", and
  forgets it when it closes. "Switch to this" is the person's choice, so it asks
  nothing more.
- `ServerSync.discover(drive, agree:)` leaves the decision to the app.
