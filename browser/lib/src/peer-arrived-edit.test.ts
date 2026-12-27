import { expect, it, vi } from 'vitest';
import type { Commit } from './commit.js';
import { commits, core, server } from './index.js';
import { LoroLoader } from './loro-loader.js';
import type { Resource } from './resource.js';
import type { Store } from './store.js';
import { mockLocalPersistence, testStore } from './test-store.js';

const LAST_COMMIT = commits.properties.lastCommit;

/** A person's Store with `drive` as a drive no server hosts. */
async function device(drive?: string) {
  const made = await testStore();
  mockLocalPersistence(made.store);
  if (drive) made.store.registerUnhostedDrive(drive);
  const published: Commit[] = [];
  const publish = vi.spyOn(made.store, 'publishPeerCommit');
  publish.mockImplementation(commit => void published.push(commit));

  return { ...made, published };
}

/** `resource` as another device gets it over a peer link: only its history. */
function arrive(store: Store, resource: Resource): Resource {
  store.applyIncoming({
    subject: resource.subject,
    loroBytes: resource.getLoroDoc()!.export({ mode: 'snapshot' }),
    source: 'peer-sync',
    forceNotify: true,
  });

  return store.resources.get(resource.subject)!;
}

async function driveWithFolder() {
  const alice = await device();
  const drive = await alice.store.newResource({
    isA: server.classes.drive,
    noParent: true,
    propVals: { [core.properties.name]: 'Shared' },
  });
  alice.store.registerUnhostedDrive(drive.subject);
  await drive.save();
  const folder = await alice.store.newResource({
    isA: 'https://atomicdata.dev/classes/Folder',
    parent: drive.subject,
    propVals: { [core.properties.name]: 'Folder' },
  });
  await folder.save();

  return { alice, drive, folder };
}

it('signs the first edit of what arrived from a peer as an ordinary commit', async () => {
  const { alice, drive, folder } = await driveWithFolder();
  expect(alice.published.map(commit => commit.isGenesis)).toEqual([true, true]);

  const bob = await device(drive.subject);

  for (const original of [drive, folder]) {
    const mine = arrive(bob.store, original);
    expect(mine.get(LAST_COMMIT)).toBeUndefined();
    await mine.set(core.properties.name, 'By Bob', false);
    await mine.save();

    const commit = bob.published.at(-1)!;
    expect(commit.subject).toBe(original.subject);
    expect(commit.signer).toBe(bob.agentDID);
    expect(commit.isGenesis).toBeUndefined();
    expect(mine.get(LAST_COMMIT)).toBeDefined();

    // Only the change: it fits on what Alice has, and nowhere else.
    const own = new LoroLoader.Loro.LoroDoc();
    own.import(original.getLoroDoc()!.export({ mode: 'snapshot' }));
    expect(own.import(commit.loroUpdate!).pending).toBeNull();
    expect(own.getMap('properties').get(core.properties.name)).toBe('By Bob');
    const empty = new LoroLoader.Loro.LoroDoc();
    expect(empty.import(commit.loroUpdate!).pending).not.toBeNull();

    // And so is the next one.
    await mine.set(core.properties.name, 'Again', false);
    await mine.save();
    expect(bob.published.at(-1)!.isGenesis).toBeUndefined();
  }

  // What Bob makes himself in the drive still starts with a genesis.
  const made = await bob.store.newResource({
    isA: 'https://atomicdata.dev/classes/Folder',
    parent: folder.subject,
    propVals: { [core.properties.name]: 'New' },
  });
  await made.save();
  expect(bob.published.at(-1)!.isGenesis).toBe(true);
  expect(bob.published.at(-1)!.subject).toBe(made.subject);
});

it('goes on with ordinary commits once a server hosts the drive', async () => {
  const { drive } = await driveWithFolder();
  const bob = await device(drive.subject);
  const mine = arrive(bob.store, drive);
  await mine.set(core.properties.name, 'By Bob', false);
  await mine.save();
  expect(bob.posted).toHaveLength(0);

  bob.store.unregisterUnhostedDrive(drive.subject);
  await mine.set(core.properties.name, 'On the server', false);
  await mine.save();
  expect(bob.posted).toHaveLength(1);
  expect(bob.posted[0].isGenesis).toBeUndefined();
  expect(bob.posted[0].subject).toBe(drive.subject);
});
