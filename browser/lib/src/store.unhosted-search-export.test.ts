import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { JSCryptoProvider } from './CryptoProvider.js';
import { core } from './ontologies/core.js';
import { csvFilename, Store } from './store.js';
import type { ClientDbWorker } from './client-db.js';

/**
 * Semantic search (#3136) and CSV export (#1978) on an unhosted drive: the
 * origin (app.atomic.place) runs no node and no server holds the drive, so
 * both must answer from the local database and ask no server.
 */
async function storeWithUnhostedDrive() {
  const keys = await Agent.generateKeyPair();
  const agent = new Agent(
    new JSCryptoProvider(keys.privateKey),
    `atomic:agent:${keys.publicKey}`,
  );
  const fetch = vi.fn(async (_url: RequestInfo | URL): Promise<Response> => {
    throw new Error('test: no node at this origin');
  });
  const store = new Store({
    agent,
    serverUrl: 'http://localhost:6767',
    inMemory: true,
    connect: false,
  });
  store.injectFetch(fetch);
  const drive = await store.createDrive('Coursework', { unhosted: true });
  const note = await store.newResource({
    parent: drive.subject,
    propVals: {
      [core.properties.name]: 'Lab notes',
      [core.properties.description]:
        'Trial 1 measured the boiling temperature of salted water.',
    },
  });
  await note.save();

  // Like the local index: a resource matches when it holds every word.
  const text = note.get(core.properties.description) as string;
  const search = vi.fn(async (query: string) =>
    query
      .toLowerCase()
      .split(' ')
      .every(word => text.toLowerCase().includes(word))
      ? [note.subject]
      : [],
  );
  const exportCsv = vi.fn(async () => ({
    name: 'Lab experiments',
    csv: 'subject,temperature\natomic:row,22.5',
  }));
  store.setClientDb({
    isReady: true,
    isInitialized: true,
    waitForInit: async () => true,
    waitForReady: async () => true,
    search,
    exportCsv,
    getResourceWithSnapshot: async () => null,
    getResourcesWithSnapshots: async (subjects: string[]) =>
      subjects.map(() => null),
    putResourceWithSnapshot: async () => {},
  } as unknown as ClientDbWorker);
  // What setting the drive up fetched (property definitions) is not the
  // feature under test.
  fetch.mockClear();

  return { store, fetch, drive: drive.subject, note: note.subject, search };
}

const requested = (fetch: ReturnType<typeof vi.fn>, path: string) =>
  fetch.mock.calls.filter(([url]) => String(url).includes(path));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('semanticSearch on an unhosted drive', () => {
  it('returns local word matches with their text, and sends no vector search', async () => {
    const { store, fetch, drive, note, search } =
      await storeWithUnhostedDrive();

    expect(store.semanticSearchIsLocal(drive)).toBe(true);
    const results = await store.semanticSearch('boiling temperature', {
      parents: drive,
      rerank: true,
    });

    expect(results).toEqual([
      {
        subject: note,
        chunk: 'Trial 1 measured the boiling temperature of salted water.',
      },
    ]);
    expect(search).toHaveBeenCalledWith(
      'boiling temperature',
      expect.objectContaining({ parents: drive }),
    );
    expect(requested(fetch, 'vector_search')).toEqual([]);
    expect(requested(fetch, 'localhost:6767')).toEqual([]);
  });

  it('finds a resource by some of the words of a question', async () => {
    const { store, drive, note } = await storeWithUnhostedDrive();

    const results = await store.semanticSearch('what was the boiling point?', {
      parents: drive,
    });

    expect(results.map(r => r.subject)).toEqual([note]);
    expect(results[0].chunk).toContain('boiling temperature');
  });

  it('still asks the server for a drive it hosts', async () => {
    const { store } = await storeWithUnhostedDrive();
    const hosted = 'http://localhost:6767/hosted-drive';
    const fromServer = vi
      .spyOn(
        store as unknown as { fetchResourceFromServer: () => Promise<never> },
        'fetchResourceFromServer',
      )
      .mockRejectedValue(new Error('test: vector search asked'));

    expect(store.semanticSearchIsLocal(hosted)).toBe(false);
    await expect(
      store.semanticSearch('anything', { parents: hosted }),
    ).rejects.toThrow('vector search asked');
    expect(String(fromServer.mock.calls[0]?.[0])).toContain('vector_search');
  });
});

describe('CSV export on an unhosted drive', () => {
  it('makes the file in the local database, not at the origin', async () => {
    const { store, fetch, drive, note } = await storeWithUnhostedDrive();

    expect(store.exportsCsvLocally(note)).toBe(true);
    expect(store.exportsCsvLocally(drive)).toBe(true);
    expect(store.exportsCsvLocally('http://localhost:6767/table')).toBe(false);

    await expect(store.exportCsv(note)).resolves.toEqual({
      filename: 'Lab-experiments.csv',
      csv: 'subject,temperature\natomic:row,22.5',
    });
    expect(requested(fetch, 'localhost:6767')).toEqual([]);
  });

  it('names the file the way the server does', () => {
    expect(csvFilename('Lab experiments')).toBe('Lab-experiments.csv');
    expect(csvFilename('a/b:c?')).toBe('abc.csv');
    expect(csvFilename('Results. ')).toBe('Results.csv');
    expect(csvFilename('')).toBe('table.csv');
  });
});
