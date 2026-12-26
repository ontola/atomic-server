import { describe, expect, it, vi } from 'vitest';
import { testStore } from './test-store.js';
import type { ClientDbWorker } from './client-db.js';
import { decodeB64 } from './base64.js';
import { decodeGenesisCert } from './genesis.js';
import type { Resource } from './resource.js';
import { RequestCancelledError } from './error.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const GENESIS = 'https://atomicdata.dev/properties/genesis';
const DRIVE = 'atomic:shared-drive';
const ONTOLOGY = 'atomic:ontology';
const CLASS = 'atomic:row-class';

const driveRow = { [core.properties.isA]: [server.classes.drive] };
const ontologyRow = {
  [core.properties.isA]: [core.classes.ontology],
  [core.properties.parent]: DRIVE,
  [DRIVE_PROP]: DRIVE,
};

/** What a new resource says its drive is: its stamp, and its signed cert. */
const drivesOf = (resource: Resource) => ({
  stamp: resource.get(DRIVE_PROP),
  cert: decodeGenesisCert(decodeB64(resource.get(GENESIS) as string)).drive,
});

/** A store with nothing in memory, over a local database holding `rows`. */
async function storeOver(rows: Record<string, Record<string, unknown>>) {
  const { store, agentDID } = await testStore();
  const reads: string[] = [];
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => {},
    getResourcesWithSnapshots: async (subjects: string[]) => {
      reads.push(...subjects);

      return subjects.map(subject => ({
        jsonAd: rows[subject]
          ? JSON.stringify({ '@id': subject, ...rows[subject] })
          : null,
        snapshot: null,
      }));
    },
    putResourceWithSnapshot: async () => {},
    putLoroSnapshot: async () => {},
    blake3Hash: async () => new Uint8Array(32),
    putBlob: async () => {},
    getBlob: async () => undefined,
  } as unknown as ClientDbWorker);
  const fetch = vi.fn(async () => {
    throw new Error('no network');
  });
  store.injectFetch(fetch);

  return { store, agentDID, reads, fetch };
}

describe('the drive of a resource made under a parent that is not loaded', () => {
  it('is the drive of that parent, in the stamp and in the cert', async () => {
    const { store, fetch } = await storeOver({ [ONTOLOGY]: ontologyRow });
    const child = await store.newResource({ parent: ONTOLOGY });

    expect(drivesOf(child)).toEqual({ stamp: DRIVE, cert: DRIVE });
    expect(fetch).not.toHaveBeenCalled();

    // What is made below it follows, from memory.
    const grandchild = await store.newResource({ parent: child.subject });
    expect(drivesOf(grandchild)).toEqual({ stamp: DRIVE, cert: DRIVE });
  });

  it('is found by walking up when the parent has no stamp', async () => {
    const { [DRIVE_PROP]: _, ...unstamped } = ontologyRow;
    const { store } = await storeOver({
      [ONTOLOGY]: unstamped,
      [DRIVE]: driveRow,
    });
    const child = await store.newResource({ parent: ONTOLOGY });

    expect(drivesOf(child)).toEqual({ stamp: DRIVE, cert: DRIVE });
  });

  it('is the parent itself when that is a drive', async () => {
    const { store } = await storeOver({ [DRIVE]: driveRow });
    const child = await store.newResource({ parent: DRIVE });

    expect(drivesOf(child)).toEqual({ stamp: DRIVE, cert: DRIVE });
  });

  it('is not the folder an older version stamped on the parent', async () => {
    const { store } = await storeOver({
      [ONTOLOGY]: ontologyRow,
      [CLASS]: {
        [core.properties.isA]: [core.classes.class],
        [core.properties.parent]: ONTOLOGY,
        [DRIVE_PROP]: ONTOLOGY,
      },
    });
    const tag = await store.newResource({ parent: CLASS });

    expect(drivesOf(tag)).toEqual({ stamp: DRIVE, cert: DRIVE });
  });

  it('is right for an uploaded file', async () => {
    const { store } = await storeOver({ [ONTOLOGY]: ontologyRow });
    store.registerUnhostedDrive(DRIVE);
    const file = new File(['x'], 'x.txt', { type: 'text/plain' });
    const [subject] = await store.uploadFiles([file], ONTOLOGY);

    expect(drivesOf(store.getResourceLoading(subject))).toEqual({
      stamp: DRIVE,
      cert: DRIVE,
    });
  });

  it('is not guessed in the cert when the parent cannot be loaded', async () => {
    const { store } = await storeOver({});
    const orphan = await store.newResource({ parent: ONTOLOGY });
    expect(drivesOf(orphan)).toEqual({ stamp: undefined, cert: '' });

    // The live stamp, which can be corrected, takes the active drive.
    store.setDrive(DRIVE);
    const inActive = await store.newResource({ parent: ONTOLOGY });
    expect(drivesOf(inActive)).toEqual({ stamp: DRIVE, cert: '' });
    // The active drive needs no copy to be known as one.
    const top = await store.newResource({ parent: DRIVE });
    expect(drivesOf(top)).toEqual({ stamp: DRIVE, cert: DRIVE });
  });

  it('reads nothing when the parent and its drive are in memory', async () => {
    const { store, reads, fetch } = await storeOver({
      [ONTOLOGY]: ontologyRow,
      [DRIVE]: driveRow,
    });
    await store.getResources([ONTOLOGY, DRIVE]);
    reads.length = 0;
    await store.newResource({ parent: ONTOLOGY });

    expect(reads).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('makes nothing when the account changes while the parent loads', async () => {
    const { store } = await storeOver({ [ONTOLOGY]: ontologyRow });
    const creating = store.newResource({ parent: ONTOLOGY });
    store.setAgent(undefined);

    await expect(creating).rejects.toBeInstanceOf(RequestCancelledError);
  });
});
