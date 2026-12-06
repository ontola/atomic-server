import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { enableLoro, LoroLoader } from './loro-loader.js';
import { core } from './ontologies/core.js';
import { Store } from './store.js';

/**
 * The local-first guide (steps 1 and 2) and "Try it in ten minutes": an
 * Agent, a Store with no `serverUrl`, a local-only Drive and a Book, all in
 * memory, in Node, with no client database and no server.
 */
async function freshAgent() {
  const keys = await Agent.generateKeyPair();

  return new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
}

/** A fresh process that never called `enableLoro()` (test-setup does). */
function unloadLoro() {
  const loader = LoroLoader as unknown as {
    _Loro: unknown;
    _initInFlight: unknown;
  };
  loader._Loro = undefined;
  loader._initInFlight = undefined;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await enableLoro();
});

describe('a Store with no server and no client database', () => {
  it('creates a local-only Drive, and saves and reads a Book in memory', async () => {
    const fetch = vi.fn(async () => {
      throw new Error('test: no network');
    });
    const store = new Store({ agent: await freshAgent(), inMemory: true });
    store.injectFetch(fetch);

    const drive = await store.createDrive('Reading list', { localOnly: true });
    store.setDrive(drive.subject);
    expect(drive.get(core.properties.name)).toBe('Reading list');

    const book = await store.newResource({
      parent: drive.subject,
      propVals: {
        [core.properties.name]: 'The Dispossessed',
        [core.properties.description]: 'Recommended by Anna',
      },
    });
    await expect(book.saveWithReceipt()).resolves.toEqual({
      status: 'persisted',
      boundary: 'memory',
    });

    await book.set(core.properties.description, 'Finished it');
    await expect(book.save()).resolves.toBe('persisted');

    const same = await store.getResource(book.subject);
    expect(same.error).toBeUndefined();
    expect(same.get(core.properties.name)).toBe('The Dispossessed');
    expect(same.get(core.properties.description)).toBe('Finished it');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('tells a subscriber about a local edit, and fails a read of what it does not hold', async () => {
    const store = new Store({ agent: await freshAgent(), inMemory: true });
    const drive = await store.createDrive('Reading list', { localOnly: true });
    const book = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'Piranesi' },
    });
    await book.save();

    const seen: unknown[] = [];
    const unsubscribe = store.subscribe(book.subject, updated => {
      seen.push(updated.get(core.properties.description));
    });
    await book.set(core.properties.description, 'Read it twice');
    await book.save();
    await vi.waitFor(() => expect(seen).toContain('Read it twice'));
    unsubscribe();

    const missing = await store.getResource('atomic:not-on-this-device');
    expect(missing.error?.message).toContain(
      "Not found in this device's store",
    );
  });

  it('still refuses a local-only save without a database unless the Store says in memory', async () => {
    const store = new Store({ agent: await freshAgent() });

    await expect(
      store.createDrive('Reading list', { localOnly: true }),
    ).rejects.toThrow(/could not be saved on this device.*inMemory: true/);
  });

  it('says what is missing when a resource has no parent and the Store no server', async () => {
    const store = new Store({ agent: await freshAgent(), inMemory: true });

    await expect(store.newResource({})).rejects.toThrow(/parent/);
  });
});

describe('a Store without enableLoro()', () => {
  it('writes and reads without anyone loading Loro first', async () => {
    unloadLoro();
    const store = new Store({ agent: await freshAgent(), inMemory: true });

    const drive = await store.createDrive('Reading list', { localOnly: true });
    const book = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'The Dispossessed' },
    });
    await expect(book.save()).resolves.toBe('persisted');

    expect(LoroLoader.isLoaded()).toBe(true);
    // The values reached the Loro documents, not only the read cache: the
    // Drive's were set before anything had loaded Loro.
    expect(
      drive.getLoroDoc()?.getMap('properties').get(core.properties.name),
    ).toBe('Reading list');
    expect(
      book.getLoroDoc()?.getMap('properties').get(core.properties.name),
    ).toBe('The Dispossessed');
    const same = await store.getResource(book.subject);
    expect(same.get(core.properties.name)).toBe('The Dispossessed');
  });
});
