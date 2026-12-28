# Native apps sync directly with a browser

**Status:** the Rust service, the desktop app and the Flutter bridge are in.
Left: the checks on real devices below.

## Why

Most drives are on no server. A browser cannot be dialed, so it only spoke
WebRTC, and native apps only spoke Iroh. A change in the browser never reached
the phone or the desktop app.

## Design: one Rust implementation

`atomic_lib::sync::webrtc::WebRtcSync` (feature `webrtc`) does for a native node
what `browser/lib/src/browser-peer-sync.ts` does for a page: it joins the room of
each drive at a signalling service, connects to at most seven others, and
reconciles and forwards edits over a data channel. The WebRTC stack is the
`webrtc` crate, so there is no `flutter_webrtc` plugin and no Dart protocol code.

- `lib/src/sync/webrtc/`: rooms, signalling, connections.
- `lib/src/sync/webrtc_link.rs`: what may cross one connection. The same rights
  checks as the browser's WASM session.

The rooms, the handshake and the frames are those of the browser; see
[browser peer sync](../docs/src/browser-peer-sync.md).

| App | How it runs the service |
| --- | --- |
| Desktop | `desktop/src/peer_sync.rs`, on the store of the embedded node. The page tells it who is signed in, the chosen signalling service, the saved peer links and the drives a Cloud Server carries, through one command (`peer_sync`), and gets the status back. |
| Flutter | `node.browserSync` in `packages/atomic_sync_flutter` |
| Plain `atomic-server` | not at all: browsers reach it over WebSocket |

Which service it uses: the one the drive names, else the one the person chose,
else the portal of the build. Without any of these it contacts nobody.

## Not built

- The desktop window does not send cursors or text that is still being typed to
  a browser. Saved edits do cross live.
- `VITE_ATOMIC_ICE_SERVERS` is a browser-only override; a native node uses the
  ICE servers of the signalling service.

## To verify on real devices

- [ ] A phone (iOS and Android) with a browser on another network: first copy,
      live edits both ways, offline edits.
- [ ] The packaged desktop app on macOS and Windows, with their firewalls.
- [ ] A network where only TURN works, for both.
- [ ] Battery and reconnects when the phone app goes to the background.
