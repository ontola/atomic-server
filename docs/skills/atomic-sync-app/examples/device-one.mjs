// Device one: makes an identity, a Drive and two Books, and syncs them to the
// node at ATOMIC_SERVER_URL. Run it once, then run device-two.mjs.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Agent, Store, core, enableLoro } from '@tomic/lib';

const SERVER = process.env.ATOMIC_SERVER_URL ?? 'http://localhost:9883';

// Load the CRDT engine before anything else. @tomic/lib 0.41.2 needs this,
// or the first read on a fresh device times out; later versions load it
// themselves, and the call only starts the load sooner.
await enableLoro();
const SECRET_FILE = '.atomic-secret';

// The identity is a keypair made here. Nothing is registered anywhere.
// The secret IS the account: keep it out of git and out of logs.
function loadOrCreateSecret() {
  if (existsSync(SECRET_FILE)) return readFileSync(SECRET_FILE, 'utf8').trim();

  return Agent.generateKeyPair().then(keys => {
    const secret = Agent.buildSecret(
      keys.privateKey,
      `atomic:agent:${keys.publicKey}`,
    );
    writeFileSync(SECRET_FILE, secret, { mode: 0o600 });

    return secret;
  });
}

const agent = Agent.fromSecret(await loadOrCreateSecret(), 'js');
const store = new Store({ agent, serverUrl: SERVER });

// The Agent's personal Drive. Its identifier is derived from the key, so the
// same secret finds the same Drive on every device. Calling this again
// returns the existing Drive.
const drive = await store.createDrive('Reading list');
store.setDrive(drive.subject);

async function addBook(title, note) {
  const book = await store.newResource({
    parent: drive.subject,
    propVals: {
      [core.properties.name]: title,
      [core.properties.description]: note,
    },
  });
  // 'persisted' means the node accepted the signed commit.
  const result = await book.save();
  console.log(`saved "${title}": ${result}`);

  return book;
}

await addBook('The Dispossessed', 'Recommended by Anna');
const book = await addBook('Piranesi', 'Short');

// Editing: set is async, so await it before save.
await book.set(core.properties.description, 'Short. Read it twice.');
console.log(`edited "Piranesi": ${await book.save()}`);

console.log(`agent ${agent.subject}`);
console.log(`drive ${drive.subject}`);
process.exit(0);
