# Step 2: a Store and a Drive, with no server

A `Store` is the in-memory graph your app reads and writes.
It used to need a `serverUrl`; now that is optional.
Give it the Agent from step 1 and it can create, sign and edit data on its own.

```ts
import { Store, core } from '@tomic/lib';

const store = new Store({ agent, inMemory: true });
```

`inMemory: true` says that, for now, the Store keeps everything in memory.
A save to an unhosted Drive then completes as soon as the change is in the Store, and nothing survives a reload.
Without it, and without the client database from [step 3](4-persist.md), the Store refuses such a save, so an app that meant to persist its data cannot report a save it would lose.
This step runs the same in a browser and in Node.

## Create a Drive

A [Drive](../hierarchy.md) is the top-level container: the unit that gets shared, synced and backed up.
Every Agent has a *personal* Drive whose identifier is derived from the Agent's key, so the same identity gets the same Drive on every device without anything to look up.

```ts
const drive = await store.createDrive('Reading list', { unhosted: true });
store.setDrive(drive.subject);

console.log(drive.subject); // atomic:…
```

`unhosted: true` means no server hosts this Drive, so the sync engine leaves it alone even if a server is connected later. It is not the same as "exists nowhere else": a backup or a paired device can still hold a copy.
You will lift that in step 4.
Without it, the Store would try to offer the Drive to whatever server it connects to, which is the right default for an app that always has one.

## Create and edit Resources

A Book is a Resource with a name and a description.
This guide reuses two Properties from the core vocabulary so it needs no schema of its own; a real app defines its own Classes and Properties in the [ontology editor](../atomicserver/gui.md) and generates types with [`@tomic/cli`](../js-cli.md).

```ts
async function addBook(title: string, note: string) {
  const book = await store.newResource({
    parent: drive.subject,
    propVals: {
      [core.properties.name]: title,
      [core.properties.description]: note,
    },
  });

  await book.save();

  return book;
}

const book = await addBook('The Dispossessed', 'Recommended by Anna');
console.log(book.subject); // atomic:… (a fresh identifier, minted here)
```

`newResource` mints a `atomic:` identifier from a genesis certificate signed by your Agent.
`save()` signs the change into the Resource's Loro document and applies it locally at once.
There is no server to wait for, so the Promise resolves to `'persisted'` as soon as the change is in the Store.
`book.saveWithReceipt()` says where it got to: here its `boundary` is `'memory'`, and once the client database is attached it is `'local-write'`.

Editing is the same call:

```ts
await book.set(core.properties.description, 'Recommended by Anna. Finished it in a weekend.');
await book.save();
```

## Read and subscribe

```ts
const same = await store.getResource(book.subject);
console.log(same.get(core.properties.name)); // The Dispossessed

const unsubscribe = store.subscribe(book.subject, updated => {
  render(updated.get(core.properties.description));
});
```

`subscribe` fires for local edits now, and for edits arriving from other devices once you sync.
The callback does not care which.

## What you have

An identity, a Drive and a Book, all signed, all created without a network request.
Reload the page, though, and the Store starts empty again: this step keeps everything in memory.
A Store with no server reads only what it holds: `getResource` on an `atomic:` subject it does not have fails at once with "Not found in this device's store".

In Node there is no persistent client database (it stores to a browser's Origin Private File System), so a Node script keeps its data in memory and gets it back from a server once it has one, in [step 4](5-sync-server.md).
Fixing that is the next step.

Next: [persisting across reloads](4-persist.md).
