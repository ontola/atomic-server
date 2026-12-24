# atomic_sync_web

Atomic Sync for a Flutter app in the browser. A browser has no native node, so
`atomic_sync_flutter` does not run there. This package gives the same parts
(`AtomicParts`: `store`, `identity`, `drives`, `sync`, `sharing`) over
`@tomic/lib` and an Atomic Server, so the screens of an app stay the same.

```dart
final node = await AtomicWeb.open(script: 'atomic/atomic_web.js');
if (node.identity.subject == null) await node.identity.signIn(secret);
await node.sync.connect('https://example.com');
await node.sync.follow(drive);            // loads it and keeps it up to date
final r = await node.store.getResource(subject);
```

Import it only in a web build, for example with
`import 'boot_node.dart' if (dart.library.js_interop) 'boot_web.dart';`.

## The script

The JavaScript side is `browser/flutter-web`. Build it and serve both files
from one folder of the app, such as `web/atomic/`:

```
cd browser && pnpm install && pnpm --filter '@tomic/flutter-web...' run build
cp flutter-web/dist/* <app>/web/atomic/
```

## How it differs from a node

- **Online only.** Drives are held in memory while the page is open and nothing
  of them is stored in the browser. A write goes to the server at once. When it
  is refused, or the server cannot be reached, the call throws and the change is
  dropped on the page too.
- **Signing in is required.** An agent is not made up on the spot, as its key
  would be gone with the browser's data. Use `AtomicAccountButton` or
  `AtomicNodeSettings` (`atomic_sync_flutter`), or `identity.signIn(secret)`.
- **The key** is kept in IndexedDB as a key the page can sign with but not read
  back. `identity.secret` is only known until the page reloads.
- **No peers, no document editor and no `installOntology`.** `peers.start()`
  throws. Values carry their datatype, so no ontology is needed to write.
- `sharing.createInviteLink` instead of `inviteLink`: signing is asynchronous
  in a browser.
