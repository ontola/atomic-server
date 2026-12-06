{{#title Build an Atomic Sync app with a coding agent}}
# Build an app with a coding agent

If you build with a coding agent (Claude Code, Cursor, Codex and the like), the data layer is where it usually goes wrong.
With a hosted backend the agent has to create a project, handle API keys, write migrations and write permission rules, and it has to get all of that right in a cloud account it cannot see into.

With Atomic Sync there is much less to set up, so there is much less to get wrong.
The identity is a key the app makes itself.
Permissions are part of the data.
The always-on node is one binary that runs on your own machine.
There is no cloud account, no API key and no secret to keep out of the repository except the user's own key.

## Give your agent the skill

The repository has a skill that takes an agent from `npm install` to a second device reading the same data: [`docs/skills/atomic-sync-app`](https://github.com/ontola/atomic-server/tree/develop/docs/skills/atomic-sync-app).
Copy the folder into your agent's skill directory, or point the agent at its `SKILL.md`.

Then ask for what you want:

> Use the atomic-sync-app skill. Build a shared shopping list that works on my laptop and my phone.

The skill holds one path with no choices on the way, two example scripts that were run as written against the published packages, and a script that starts a local node.
It also says plainly what it does not cover, so the agent can tell you, and not guess.

## The path that works today

This is what the skill has the agent write, and it runs as it stands against the published `@tomic/lib` 0.41.2 and a local AtomicServer.
Install with `npm install @tomic/lib loro-crdt`.
From the version after 0.41.2 `loro-crdt` comes with `@tomic/lib` and loads by itself, so the `enableLoro()` line is optional there.

```ts
import { Agent, CollectionBuilder, Store, core, enableLoro } from '@tomic/lib';

await enableLoro(); // needed in 0.41.2, optional after

// Device one. An identity is a keypair; the secret is the account.
const keys = await Agent.generateKeyPair();
const secret = Agent.buildSecret(keys.privateKey, `atomic:agent:${keys.publicKey}`);
const agent = Agent.fromSecret(secret, 'js');
const store = new Store({ agent, serverUrl: 'http://localhost:9883' });

// The Agent's personal Drive. Same secret, same Drive, on every device.
const drive = await store.createDrive('Reading list');
store.setDrive(drive.subject);

const book = await store.newResource({
  parent: drive.subject,
  propVals: { [core.properties.name]: 'The Dispossessed' },
});
await book.save(); // 'persisted' once the node accepted it

// Device two. Only the secret crosses over.
const agent2 = Agent.fromSecret(secret, 'js');
const store2 = new Store({ agent: agent2, serverUrl: 'http://localhost:9883' });
const driveSubject = await agent2.privateDriveSubject();
store2.setDrive(driveSubject);

const children = new CollectionBuilder(store2)
  .setProperty(core.properties.parent)
  .setValue(driveSubject)
  .build();

for (const subject of await children.getAllMembers()) {
  const resource = await store2.getResource(subject);
  console.log(resource.get(core.properties.name));
  store2.subscribe(subject, updated => {
    // Fires for edits from any device, as they arrive.
  });
}
```

The list also holds the Drive's default ontology; the skill's example filters it out.

To try the data layer before there is a node, leave the server out: `new Store({ agent, inMemory: true })` and `store.createDrive('Reading list', { localOnly: true })` give a Drive that lives in memory, in Node or a browser (a version after 0.41.2).
See [step 2 of the local-first guide](../local-first-guide/3-store-and-drive.md).

## Or point it at the docs

Every page of these docs is also served as markdown, and there are two files made for language models:

- [`/llms.txt`](https://docs.atomicdata.dev/llms.txt), a short index of the pages that matter for building an app.
- [`/llms-full.txt`](https://docs.atomicdata.dev/llms-full.txt), the builder documentation as one file.

Add `.md` to a page's address, in place of `.html`, for its markdown.

## What an agent tends to get wrong

Models have read a lot of older Atomic Data material, and the API has changed since.
These are the mistakes we see, and the skill warns about each:

- **Writing commits by hand** with `set`, `remove` or `push`. The server rejects those. Call `resource.set()` and `resource.save()`.
- **On 0.41.2, forgetting `loro-crdt` or `await enableLoro()`.** That version needs both, and without them the first read on a fresh device times out. Later versions install and load it themselves.
- **Adding an auth service.** There are no users to register. The key signs every write, and every node checks it.
- **Treating AtomicServer as a REST backend** to call with `fetch`. Your app talks to the local `Store`, and the store syncs.

[Coming from older Atomic Data](coming-from-older-atomic-data.md) has the full list of what changed.

## What is not there yet

I would rather you hear this from me than find out halfway.

- **Offline storage in the browser is a build step.** The local database is a WASM module that is not on npm yet, so you build it from the repository. See [persist across reloads](../local-first-guide/4-persist.md). Until you add it, a browser app keeps its data in memory and loads it from the node.
- **Node keeps data in memory.** The local database needs a browser's Origin Private File System, so a Node process keeps what it has in memory and gets it back from the node after a restart.
- **Your agent still has to design the app.** What counts as the same record, what happens to a rejected edit, how a lost key is recovered: the engine does not decide these. See [what the engine does not decide](building-on-the-sync-engine.md#what-the-engine-does-not-decide).
- **Atomic has not reached 1.0.** Pin your versions.

## Let an agent work in your Drive

This page is about building an app.
If you want an agent to read and edit the data in a Drive you already have, see the [Atomic drive skill](../atomicserver/atomic-drive-skill.md).
