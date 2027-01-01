# Browser peer sync (WebRTC)

A browser tab cannot be dialed by another device. WebRTC gets around that, so this is the transport of [Atomic Sync](sync.md) for a browser that syncs directly with another browser or with a native app. It carries the same signed commits and applies the same rights checks as WebSocket and Iroh.

Up to eight devices can sync a drive this way without a server holding the data.
Devices signed in with the same agent find each other by themselves. To sync with
someone else, share the drive with an invite link: it introduces the devices and
gives the other person access. The drive also goes on their own list of drives, so
that their other devices get it too. Open the link in a browser, or paste it in the
Flutter app under **User > Open an invite**.
Local browser storage is enabled when connecting so edits survive reloads.

Both devices must be open to exchange changes. Signed edits, presence, document
updates and attachment blobs use an encrypted WebRTC data channel. Offline edits
remain in local storage and reconcile when the devices meet again. Closing every
replica makes the data unavailable to other people until a replica returns. A
Cloud Server can provide an always-online replica independently of peer pairing.

## Native apps

A native app takes part with the `webrtc` feature of `atomic_lib`
(`atomic_lib::sync::webrtc::WebRtcSync`). It joins the same rooms and speaks the
same protocol, so a browser does not need to know what is on the other side. The
desktop app and the Flutter SDK use it. A few things differ from two browsers:

- The app keeps its data in its own node, so it syncs every drive that node holds and
  that no server carries. The desktop app keeps syncing while its window is
  closed to the tray.
- Saved edits cross right away. In the desktop app, cursors and text that is
  still being typed do not reach the browser yet; the text does once it is saved.
- A plain AtomicServer does not join these rooms. Browsers reach it over WebSocket.

Without a signaling service in the build, on the drive or in the app's settings,
nothing is contacted and nothing syncs this way.

## Discovery and transport

A random 256-bit room secret in the invitation identifies a rendezvous room at
the managed signaling service's `/webrtc-signal`. The secret is sent in the WebSocket join message, not its URL.
The signaling server exchanges offers and answers and keeps no drive data. There
is no Pkarr lookup. Each room supports up to eight devices in a full mesh; the app remembers
one link per drive and agent.
Each device maintains up to seven independent authenticated connections. Local
edits and presence go directly to each connected peer; incoming frames are not
rebroadcast. Reconciliation carries persisted state across reconnects, and what
another device sent. Each device looks every two seconds whether it is needed: while
both sides have the same and nothing changes, they compare only about every half minute. A failed
connection only retries that peer, and the group continues when the invitation
creator leaves. Larger groups and rotating connections are not implemented.

Devices signed in with the same agent need no invitation: they meet in a room
whose name is a hash of the drive's id. **Anybody who knows the id of a drive can
enter that room, and gets the local and public IP addresses of every device in
it before proving who they are.** WebRTC needs those addresses to connect, and
only checks the other side once connected. Such a stranger gets no data, but
does learn where your devices are on the network, and that they are online. The
signaling service sees the same. Treat a drive's id as something you share only
with people who may know that, or use no signaling service.

For a device with no local drive state, the invitation creator must be reachable
for the initial trusted download. Once initialized, the drive's stored permissions
authorize other peers independently. A drive that you may only read comes over
from your own other devices as well; after that first copy it changes by signed
commits only. Those come straight from the device of someone who may write the
drive. Your second device can therefore stay behind on edits that were made
while it was off, until it is open together with such a device: your first
device does not pass them on. Your name and the rest of your profile are in no
drive. They go only to devices signed in with the same agent. Any initialized member can create an invite
for the existing room, naming themselves as that initial trusted peer; this does
not create a separate group or change anyone's permissions.

An invite to edit also works for someone who has the drive and may only read
it. When they open it, their device shows the invite once, only to a device that
proved to be the inviter's, and that device adds the right. The inviter is
trusted for nothing else then: the drive's own permissions keep deciding who may
join. What a peer may not write is left out, and the rest keeps syncing.

Peers authenticate using Atomic agent signatures over a fresh challenge bound to
the drive and both WebRTC certificate fingerprints. The local Rust node validates
permissions, drive scope and signed commits before persisting received data.
Snapshot reconciliation uses the existing authenticated-writer trust policy;
snapshots are not independently signed state certificates. Deletions require
signed evidence. Pair only with agents you intend to trust with the drive.

WebRTC attempts a direct connection using ICE/STUN. The UI reports whether the
selected path is direct or relayed. TURN, when configured, relays encrypted data
when direct connections fail. Neither signaling nor TURN is an always-online
storage replica. Browser execution can be suspended in background tabs.

## Operator configuration

The signaling endpoint is a small WebSocket service, separate from an AtomicServer data node.
It only introduces devices to each other and never stores data. The app on [atomic.place](https://atomic.place)
uses the one that service runs; a build points elsewhere with `VITE_MANAGED_PORTAL_URL`.

`VITE_ATOMIC_SIGNALING_URL` overrides discovery for self-hosted/community
services. Use WSS outside loopback development. Local portal Vite proxies
`/webrtc-signal` to `ATOMIC_SAAS_API_ORIGIN` with WebSocket support.

Invitations preserve their chosen endpoint. Experimental links from earlier
versions of this PR that point at a data node must be disconnected and recreated
against SaaS; explicit custom endpoints are not silently rewritten.

The endpoint supplies Cloudflare's public STUN address. For coturn REST
credentials, configure the signaling process with:

- `ATOMIC_SAAS_WEBRTC_TURN_URLS`: comma-separated `turn:` / `turns:` URLs.
- `ATOMIC_SAAS_WEBRTC_TURN_SECRET`: coturn's shared authentication secret.

Only one-hour credentials are sent to clients. Never put the shared secret in a
frontend environment variable. `VITE_ATOMIC_ICE_SERVERS` can override the supplied
ICE configuration for development. TURN bandwidth and public service operation
remain the operator's responsibility; subscription-free access is a deployment
policy, not a guarantee of free infrastructure.

Signaling limits rooms to eight peers, 512 concurrent rooms and 2048 sockets. It
limits message sizes and message rates, removes empty rooms and renews sockets
after 30 minutes. Public operators should also apply network-level abuse limits.

## Current limits and verification

Frames are limited to 16 MiB, and to 8 KiB until the peer is authenticated. This
bounds a single snapshot or blob transfer: a larger one is left out, and the rest
of the drive still syncs. A browser holds up to 64 MiB that it did not handle yet
and leaves out what comes on top of that until the next reconcile.
Larger attachments need additional application-level chunking. Sync sends the
resources available in the browser's local database. A partial cache of a hosted
drive is not proof that the browser holds the entire drive.

Group acceptance uses eight separate Chromium contexts, real WebRTC and OPFS, distinct
agents, and no AtomicServer data requests. It exercises initial replication,
concurrent creations, group presence, attachments, creator departure, offline
reconciliation and signed deletion. A ninth room member is rejected. The separate
two-browser acceptance also checks reload persistence. The Sync page controls are separately exercised in Chromium.
The lower-level transport also runs in Firefox. Two physical devices, full
Firefox drive sync, forced TURN, and a deployed public service remain unverified.

## Local acceptance without a data server

In the matching `atomic-saas` checkout:

```sh
cargo run --example peer_signaling
```

This fixture runs the same SaaS handler on loopback port 6791 without account,
billing or node provisioning dependencies. In `atomic-server`:

```sh
ATOMIC_PEER_SIGNALING_URL=ws://127.0.0.1:6791/webrtc-signal node browser/e2e/scripts/verify-peer-mesh.mjs
ATOMIC_PEER_SIGNALING_URL=ws://127.0.0.1:6791/webrtc-signal node browser/e2e/scripts/verify-peer-sync.mjs
```

`verify-native-peer-sync.mjs` in the same folder checks a browser against a native
node (`cargo build -p atomic_lib --features webrtc,db-redb --example webrtc_peer`).
None of these scripts starts an AtomicServer process. They use real WASM/OPFS and reject
HTTP data requests. Public SaaS deployment and forced-TURN verification remain
separate release checks.
