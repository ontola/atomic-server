// Device two: signs in with the same secret, finds the same Drive on the node,
// lists the Books and follows live edits. Run it after device-one.mjs.
import { readFileSync } from 'node:fs';
import { Agent, CollectionBuilder, Store, core, enableLoro } from '@tomic/lib';

const SERVER = process.env.ATOMIC_SERVER_URL ?? 'http://localhost:9883';

// Load the CRDT engine before anything else. @tomic/lib 0.41.2 needs this,
// or the first read on a fresh device times out; later versions load it
// themselves, and the call only starts the load sooner.
await enableLoro();
const ONTOLOGY = 'https://atomicdata.dev/class/ontology';

// On a real second device the user pastes or scans the secret.
const secret = readFileSync('.atomic-secret', 'utf8').trim();
const agent = Agent.fromSecret(secret, 'js');
const store = new Store({ agent, serverUrl: SERVER });

// No lookup needed: the personal Drive's identifier follows from the key.
const driveSubject = await agent.privateDriveSubject();
store.setDrive(driveSubject);
const drive = await store.getResource(driveSubject);

if (drive.error) throw drive.error;
console.log(`drive "${drive.get(core.properties.name)}"`);

// Everything whose parent is the Drive. A Drive also holds its default
// ontology, so leave that out. With your own Classes, query on isA instead.
const children = new CollectionBuilder(store)
  .setProperty(core.properties.parent)
  .setValue(driveSubject)
  .build();

for (const subject of await children.getAllMembers()) {
  const resource = await store.getResource(subject);

  if (resource.hasClasses(ONTOLOGY)) continue;

  console.log(`- ${resource.get(core.properties.name)}: ${resource.get(core.properties.description)}`);

  // Fires for edits from any device, as they arrive.
  store.subscribe(subject, updated => {
    console.log(`changed: ${updated.get(core.properties.name)}: ${updated.get(core.properties.description)}`);
  });
}

// Set WATCH=1 to keep listening for live edits.
if (!process.env.WATCH) process.exit(0);
