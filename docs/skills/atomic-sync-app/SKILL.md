---
name: atomic-sync-app
description: Build an app on Atomic Sync with @tomic/lib, from npm install to a second device reading the same data. Use when a task asks for a local-first, multi-device or offline-capable app, or for a data layer without a hosted backend.
---

Atomic Sync is a local-first data layer for apps: storage, identity,
permissions and sync in one library. This skill is the shortest path that is
known to work with the published packages. Follow the steps in order and do
not substitute APIs from memory: older Atomic Data tutorials describe an API
that no longer exists (see "Do not" below).

Checked against `@tomic/lib` 0.41.2 and `atomic-server` 0.41.2 on Node 22.
Both example scripts in `examples/` were run as written.

## 1. Install

```sh
npm install @tomic/lib loro-crdt
```

`loro-crdt` is the CRDT engine every resource is stored in. In 0.41.2 it is an
optional peer dependency that is required for everything here, and it has to
be loaded with `await enableLoro()` before the first read. Versions after
0.41.2 depend on it and load it themselves; installing it and calling
`enableLoro()` is then harmless, so the steps below keep both.

## 2. Start a node

Devices meet at an always-on node, an AtomicServer. For development, run one
locally. From the project folder:

```sh
sh <this skill's folder>/scripts/start-node.sh
```

It starts a node at `http://localhost:9883` and keeps its data in
`./.atomic-node`. It does nothing if a node already answers there. Add
`.atomic-node` and `.atomic-secret` to `.gitignore`.

A fresh self-hosted node accepts a new Drive from any Agent, so there is no
account, API key or project to create. If the user already has a node, set
`ATOMIC_SERVER_URL` to its origin and skip this step.

## 3. First device: identity, Drive, data

Copy `examples/device-one.mjs` and run it with `node device-one.mjs`. The
calls, in order:

```js
import { Agent, Store, core, enableLoro } from '@tomic/lib';

await enableLoro(); // needed in 0.41.2, harmless after

// An identity is a keypair. The secret is the account.
const keys = await Agent.generateKeyPair();
const secret = Agent.buildSecret(keys.privateKey, `atomic:agent:${keys.publicKey}`);
const agent = Agent.fromSecret(secret, 'js');

const store = new Store({ agent, serverUrl: 'http://localhost:9883' });

// The Agent's personal Drive. Same secret, same Drive, on every device.
const drive = await store.createDrive('Reading list');
store.setDrive(drive.subject);

const book = await store.newResource({
  parent: drive.subject,
  propVals: {
    [core.properties.name]: 'The Dispossessed',
    [core.properties.description]: 'Recommended by Anna',
  },
});
await book.save(); // resolves to 'persisted' once the node accepted it

await book.set(core.properties.description, 'Finished it'); // set is async
await book.save();
```

Store the secret where the platform keeps secrets. The example writes
`.atomic-secret` with mode 600; in a browser use the platform's credential
storage, and `localStorage` only for a prototype. Never log or commit it.

## 4. Second device: same secret, same data

Copy `examples/device-two.mjs` and run it with `node device-two.mjs`. It signs
in with the secret from step 3, and needs nothing else:

```js
import { Agent, CollectionBuilder, Store, core, enableLoro } from '@tomic/lib';

await enableLoro();

const agent = Agent.fromSecret(secret, 'js');
const store = new Store({ agent, serverUrl: 'http://localhost:9883' });

const driveSubject = await agent.privateDriveSubject();
store.setDrive(driveSubject);
const drive = await store.getResource(driveSubject);
if (drive.error) throw drive.error;

const children = new CollectionBuilder(store)
  .setProperty(core.properties.parent)
  .setValue(driveSubject)
  .build();

for (const subject of await children.getAllMembers()) {
  const resource = await store.getResource(subject);
  if (resource.hasClasses('https://atomicdata.dev/class/ontology')) continue;

  console.log(resource.get(core.properties.name));
  store.subscribe(subject, updated => {
    // Fires for edits from any device, as they arrive.
  });
}
```

Run it with `WATCH=1` to keep it listening, edit a Book from the first device,
and the callback fires.

## 5. Done means

- `device-one.mjs` prints `persisted` for every save.
- `device-two.mjs`, in a separate process, prints the Drive's name and both
  Books.

Then build the app's own UI on the same calls. In React use `@tomic/react`
(`useResource`, `useValue`, `useCollection`); it re-exports `@tomic/lib`.

## What this path does not cover

Say so to the user when it matters; do not paper over it.

- **Offline persistence.** The store above is in memory and loads from the
  node. In Node that is all there is: the client database needs a browser.
  In the browser, keeping data across reloads without a network needs the
  client database (`ClientDbWorker`), whose WASM module is not on npm yet and
  must be built from the repository. See
  https://docs.atomicdata.dev/local-first-guide/4-persist.html.
- **Your own types.** The example reuses `name` and `description` from the
  core vocabulary. A real app defines Classes and Properties; see
  https://docs.atomicdata.dev/schema/intro.html and `@tomic/cli`.
- **Sharing with other people.** Add their Agent to the Drive's `read` or
  `write` list, or send an invite:
  https://docs.atomicdata.dev/invitations.html.
- **Business rules.** Edits made apart merge automatically. Merging does not
  check that the result is valid for the app. See
  https://docs.atomicdata.dev/local-first-guide/7-design-decisions.html.
- **Key recovery.** Losing the secret loses the identity. The app decides how
  it is backed up.
- **Production hosting.** `start-node.sh` is for development. See
  https://docs.atomicdata.dev/atomicserver/installation.html.

## Do not

- On 0.41.2, do not skip `await enableLoro()`. Without it the first read on
  a fresh device times out after ten seconds. Later versions load Loro
  themselves and fail at once, saying what is missing, if they cannot.
- Do not call `resource.set()` without `await`, then `save()`.
- Do not build commits by hand with `set`, `remove` or `push` fields. The
  server rejects them; commits carry a Loro update, and `resource.save()`
  makes them.
- Do not compare subjects with `===`. The same resource can be spelled
  `atomic:…` or `did:ad:…`.
- Do not construct a `Store` without `serverUrl` on this path: the second
  device needs the node. A Store with no server is for trying the data layer
  alone (after 0.41.2): `new Store({ agent, inMemory: true })` and
  `createDrive(name, { localOnly: true })`, with everything in memory. See
  https://docs.atomicdata.dev/local-first-guide/3-store-and-drive.html.
- Do not register users, issue tokens or add an auth service. The Agent's key
  signs every write, and the node checks it.
- Do not run `device-one.mjs` twice and expect one copy: it adds the Books
  again.

## More

The full builder documentation as one file:
https://docs.atomicdata.dev/llms-full.txt
