import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import type { ClientDbWorker } from './client-db.js';
import { CollectionBuilder } from './collectionBuilder.js';
import type { OutboxEntry } from './local-outbox.js';
import { LoroLoader } from './loro-loader.js';
import { collections } from './ontologies/collections.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { Resource } from './resource.js';
import { Store } from './store.js';

/**
 * A first visit: the browser's local database was created by this page load,
 * so it has no answer to wait for. Reads go straight to the server, measured
 * at 1.7 s earlier for the sidebar. A returning visitor's database answers
 * first, without a request.
 */
const HOME = 'https://node.example.com';
const DRIVE = 'atomic:drive';
const FOLDER = 'atomic:folder';
const CHILD = 'atomic:child';
const NAME = core.properties.name;

const history = (name: string) => {
  const doc = new LoroLoader.Loro.LoroDoc();
  doc.getMap('properties').set(NAME, name);
  doc.getMap('properties').set(core.properties.parent, DRIVE);
  doc.commit();

  return doc;
};

const base64 = (doc: ReturnType<typeof history>) =>
  Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64');

/** A database whose worker is still opening. */
function openingDb() {
  const ready = Promise.withResolvers<boolean>();
  const db = {
    isReady: false,
    isInitialized: false,
    waitForInit: () => ready.promise.then(() => undefined),
    waitForReady: () => ready.promise,
    query: vi.fn(async () => ({ subjects: [CHILD], count: 1 })),
    getResourceWithSnapshot: vi.fn(async () => ({
      jsonAd: JSON.stringify({ '@id': CHILD, [NAME]: 'Local' }),
      snapshot: null,
    })),
    getResourcesWithSnapshots: vi.fn(async (subjects: string[]) =>
      subjects.map(subject => ({
        jsonAd: JSON.stringify({ '@id': subject, [NAME]: 'Local' }),
        snapshot: null,
      })),
    ),
    putResource: async () => undefined,
    putResourceWithSnapshot: async () => undefined,
    putLoroSnapshot: async () => undefined,
    removeResource: async () => undefined,
    flush: async () => undefined,
  };

  return {
    db: db as unknown as ClientDbWorker,
    query: db.query,
    open: () => {
      db.isReady = true;
      db.isInitialized = true;
      ready.resolve(true);
    },
  };
}

async function setup(opts: {
  isNew: boolean;
  answer?: () => Response | Promise<Response>;
}) {
  const store = new Store({
    serverUrl: HOME,
    agent: await Agent.generateNonExtractable(),
    connect: false,
  });
  // `connect: false` stands for an origin without a node, which this is not.
  (store as unknown as { serverUrlWithoutSocket?: string })[
    'serverUrlWithoutSocket'
  ] = undefined;
  vi.spyOn(store, 'waitForServerConnected').mockResolvedValue(false);
  const local = openingDb();
  store.setClientDb(local.db);
  store.setClientDbIsNew(opts.isNew);

  const doc = history('Server');
  const requests: string[] = [];
  store.injectFetch(async input => {
    const url = String(input);
    requests.push(url);
    if (opts.answer) return opts.answer();

    const child = {
      '@id': CHILD,
      [NAME]: 'Server',
      [core.properties.parent]: DRIVE,
      [commits.properties.loroUpdate]: base64(doc),
    };

    return Response.json(
      url.includes('/query')
        ? [
            child,
            {
              '@id': url,
              [collections.properties.members]: [CHILD],
              [collections.properties.totalMembers]: 1,
            },
          ]
        : child,
    );
  });

  return { store, requests, doc, ...local };
}

const childrenOf = (store: Store, parent: string) =>
  new CollectionBuilder(store)
    .setDrive(DRIVE)
    .setProperty(core.properties.parent)
    .setValue(parent)
    .setIncludeNested(parent === DRIVE)
    .buildAndFetch();

/** Until a read waits for the database, and hears when that turns out new. */
const waitsForDatabase = (store: Store) =>
  vi.waitFor(
    () =>
      expect(
        (store as unknown as { clientDbNewWaiters: Set<unknown> })
          .clientDbNewWaiters.size,
      ).toBeGreaterThan(0),
    10_000,
  );

/** Lets everything that is not waiting for the database run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

afterEach(() => vi.restoreAllMocks());

describe('a query on a first visit', () => {
  it('waits for the database when the server in use lacks the drive', async () => {
    const { store, requests, open } = await setup({ isNew: false });
    store.setDriveServer(DRIVE, 'https://other.example');
    // The class itself is public, so only the drive can keep this local.
    const list = new CollectionBuilder(store)
      .setDrive(DRIVE)
      .setProperty(core.properties.isA)
      .setValue(core.classes.class)
      .buildAndFetch();
    await settle();
    store.setClientDbIsNew(true);
    await settle();
    expect(requests).toEqual([]);

    open();
    expect((await list).totalMembers).toBe(1);
    expect(requests).toEqual([]);
  });

  it.each([DRIVE, FOLDER])(
    'asks the server while the database is still opening (%s)',
    async parent => {
      const { store, requests, query } = await setup({ isNew: true });
      const page = await childrenOf(store, parent);

      expect(await page.getMemberWithIndex(0)).toBe(CHILD);
      expect(requests).toHaveLength(1);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it.each(['answered', 'failed'])(
    'says when the root list is in (%s)',
    async result => {
      const { store } = await setup({
        isNew: true,
        answer:
          result === 'failed'
            ? () => {
                throw new TypeError('Failed to fetch');
              }
            : undefined,
      });
      let settled = false;
      void store.rootListSettled.then(() => (settled = true));

      if (result === 'answered') await childrenOf(store, FOLDER);
      await settle();
      expect(settled).toBe(false);

      // The database stays closed: a failed request must not wait for it.
      void childrenOf(store, DRIVE);
      await vi.waitFor(() => expect(settled).toBe(true));
    },
  );

  it('releases a query that already waits when the database turns out new', async () => {
    const { store, requests } = await setup({ isNew: false });
    const pending = childrenOf(store, DRIVE);
    await waitsForDatabase(store);
    expect(requests).toHaveLength(0);

    store.setClientDbIsNew(true);
    expect(await (await pending).getMemberWithIndex(0)).toBe(CHILD);
    expect(requests).toHaveLength(1);
  });

  it('falls back to the local database when the server cannot be reached', async () => {
    const { store, query, open } = await setup({
      isNew: true,
      answer: () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const pending = childrenOf(store, DRIVE);
    await settle();
    open();

    expect(await (await pending).getMemberWithIndex(0)).toBe(CHILD);
    expect(query).toHaveBeenCalled();
  });

  it.each(['unhosted', 'synced'] as const)(
    'stays local for a drive that is %s',
    async why => {
      const { store, requests, query, open } = await setup({ isNew: true });
      if (why === 'unhosted') store.registerUnhostedDrive(DRIVE);
      else store.finishDriveSync(DRIVE, 1, Date.now());

      const pending = childrenOf(store, DRIVE);
      await settle();
      open();
      await pending;

      expect(query).toHaveBeenCalled();
      expect(requests).toEqual([]);
    },
  );
});

it('a returning visitor gets the local answer without a request', async () => {
  const { store, requests, query, open } = await setup({ isNew: false });
  const pending = childrenOf(store, DRIVE);
  const read = store.getResource(CHILD);
  await settle();
  open();

  expect(await (await pending).getMemberWithIndex(0)).toBe(CHILD);
  expect((await read).get(NAME)).toBe('Local');
  expect(query).toHaveBeenCalled();
  expect(requests).toEqual([]);
});

describe('a read on a first visit', () => {
  it('asks the server while the database is still opening', async () => {
    const { store, requests } = await setup({ isNew: true });

    expect((await store.getResource(CHILD)).get(NAME)).toBe('Server');
    expect(requests).toHaveLength(1);
  });

  it('is released when the database turns out new', async () => {
    const { store } = await setup({ isNew: false });
    const pending = store.getResource(CHILD);
    await waitsForDatabase(store);
    store.setClientDbIsNew(true);

    expect((await pending).get(NAME)).toBe('Server');
  });

  it('lists ask the server too', async () => {
    const { store, requests } = await setup({ isNew: true });
    const [child] = await store.getResources([CHILD]);

    expect(child.get(NAME)).toBe('Server');
    expect(requests).toHaveLength(1);
  });

  it('falls back to the local database when the server cannot be reached', async () => {
    const { store, open } = await setup({
      isNew: true,
      answer: () => {
        throw new TypeError('Failed to fetch');
      },
    });
    const pending = store.getResource(CHILD);
    await settle();
    open();

    expect((await pending).get(NAME)).toBe('Local');
  });

  it('falls back to the local database when the server does not answer', async () => {
    vi.useFakeTimers();

    try {
      const { store, open } = await setup({
        isNew: true,
        answer: () => new Promise<Response>(() => undefined),
      });
      const pending = store.getResource(CHILD);
      open();
      await vi.advanceTimersByTimeAsync(5000);

      expect((await pending).get(NAME)).toBe('Local');
    } finally {
      vi.useRealTimers();
    }
  });

  describe('when the first request hangs and the local database is empty', () => {
    const list = (url: string, members = [CHILD]) =>
      Response.json({
        '@id': url,
        [collections.properties.members]: members,
        [collections.properties.totalMembers]: members.length,
      });

    const hanging = async () => {
      const first = Promise.withResolvers<Response>();
      const visit = await setup({ isNew: true });
      const urls: string[] = [];
      visit.store.injectFetch(async input => {
        urls.push(String(input));

        return urls.length === 1 ? first.promise : list(String(input));
      });
      visit.query.mockResolvedValue({ subjects: [], count: 0 });
      visit.open();

      return { ...visit, first, urls };
    };

    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it('asks again once the socket is connected', async () => {
      const { store, first, urls } = await hanging();
      const pending = childrenOf(store, DRIVE);
      await vi.advanceTimersByTimeAsync(1000);
      vi.spyOn(store, 'serverConnected', 'get').mockReturnValue(true);
      (store as unknown as { _serverConnected: boolean })._serverConnected =
        true;
      await vi.advanceTimersByTimeAsync(5000);

      const collection = await pending;
      expect(collection.totalMembers).toBe(1);
      expect(urls).toHaveLength(2);

      // The first answer is older than the list on screen.
      first.resolve(list(urls[0], []));
      await vi.advanceTimersByTimeAsync(100);
      expect(collection.totalMembers).toBe(1);
      expect(await collection.getAllMembers()).toEqual([CHILD]);
    });

    it('waits for that request without a socket, instead of showing no members', async () => {
      const { store, first, urls } = await hanging();
      let done = false;
      const pending = childrenOf(store, DRIVE).finally(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(done).toBe(false);

      first.resolve(list(urls[0]));
      await vi.advanceTimersByTimeAsync(100);
      expect((await pending).totalMembers).toBe(1);
      expect(urls).toHaveLength(1);
    });
  });

  it('leaves a subject with an unsent edit to the local database', async () => {
    const { store } = await setup({ isNew: true });
    expect(store.serverAnswersFirst(CHILD)).toBe(true);
    vi.spyOn(store.outbox, 'hasPending').mockReturnValue(true);
    expect(store.serverAnswersFirst(CHILD)).toBe(false);
  });

  it('is over once another agent or database takes its place', async () => {
    const { store } = await setup({ isNew: true });
    store.setAgent(await Agent.generateNonExtractable());
    expect(store.serverAnswersFirst(CHILD)).toBe(false);

    store.setClientDbIsNew(true);
    store.setClientDb(openingDb().db);
    expect(store.serverAnswersFirst(CHILD)).toBe(false);
  });
});

describe('the root list while a write waits to be sent', () => {
  const listWhilePending = async (drive: string, expected: number) => {
    const { store, requests } = await setup({ isNew: true });
    const pending = new Resource('atomic:pending');
    vi.spyOn(pending, 'get').mockImplementation(prop =>
      prop === core.properties.parent ? drive : undefined,
    );
    store.resources.set(pending.subject, pending);
    vi.spyOn(store.outbox, 'pending').mockReturnValue([
      { subject: pending.subject } as OutboxEntry,
    ]);
    void childrenOf(store, DRIVE).catch(() => undefined);
    // A busy machine can need longer than `settle` to get to the request.
    await vi.waitFor(() => expect(requests).toHaveLength(expected), 10_000);
    await settle();

    return requests.length;
  };

  it('still comes from the server when the write is in another drive', async () => {
    expect(await listWhilePending('atomic:other-drive', 1)).toBe(1);
  });

  it('waits for the local database when the write is in this drive', async () => {
    expect(await listWhilePending(DRIVE, 0)).toBe(0);
  });
});

it('never asks the server for the list of a drive it does not host', async () => {
  const { store, requests } = await setup({ isNew: true });
  store.registerUnhostedDrive(DRIVE);
  void childrenOf(store, DRIVE).catch(() => undefined);
  await settle();

  expect(requests).toHaveLength(0);
});

describe('children that come along with the root query', () => {
  it('are edited on top of the history of the server', async () => {
    const { store, doc } = await setup({ isNew: true });
    await childrenOf(store, DRIVE);
    const child = store.resources.get(CHILD)!;

    // Before anything loads its document, the local database gets the bytes
    // that arrived, not a document rebuilt from the values.
    const row = child.toClientDbRow();
    expect(row?.kind).toBe('loro');

    const stored = new LoroLoader.Loro.LoroDoc();
    stored.import((row as { snapshot: Uint8Array }).snapshot);
    expect(stored.oplogVersion().toJSON()).toEqual(doc.oplogVersion().toJSON());

    child.getLoroDoc();
    expect(child.hasUnsavedChanges()).toBe(false);

    // The server can apply an edit to the document it has.
    const before = doc.oplogVersion();
    await child.set(NAME, 'Edited', false);
    const imported = doc.import(child.exportLoroDeltaForDrain(false)!.bytes);
    expect(imported.pending).toBeNull();
    expect(doc.getMap('properties').toJSON()).toEqual({
      [NAME]: 'Edited',
      [core.properties.parent]: DRIVE,
    });
    // The edit alone, by one new peer: nothing of the server's was remade.
    expect(doc.oplogVersion().toJSON().size).toBe(before.toJSON().size + 1);
    expect(doc.opCount()).toBe(3);
  });

  it('are left out without a history, so that their own read brings it', async () => {
    const { store } = await setup({
      isNew: true,
      answer: () =>
        Response.json([
          { '@id': CHILD, [NAME]: 'Bare' },
          {
            '@id': `${HOME}/query`,
            [collections.properties.members]: [CHILD],
            [collections.properties.totalMembers]: 1,
          },
        ]),
    });
    const page = await childrenOf(store, DRIVE);

    expect(store.resources.get(CHILD)?.get(NAME)).toBeUndefined();
    expect(await page.getMemberWithIndex(0)).toBe(CHILD);
  });

  it('do not take the mark of a partial copy into their history', async () => {
    const doc = history('Form');
    const { store } = await setup({
      isNew: true,
      answer: () =>
        Response.json({
          '@id': CHILD,
          [NAME]: 'Form',
          [core.properties.incomplete]: true,
          [commits.properties.loroUpdate]: base64(doc),
        }),
    });
    const child = await store.getResource(CHILD);

    expect(
      child.getLoroDoc()!.getMap('properties').get(core.properties.incomplete),
    ).toBeUndefined();
    expect(child.getLoroDoc()!.oplogVersion().toJSON()).toEqual(
      doc.oplogVersion().toJSON(),
    );
  });
});

describe('revalidating what the page brought along', () => {
  it('asks the server on a first visit, without going back to loading', async () => {
    const { store, requests } = await setup({ isNew: true });
    const shown = store.getResourceLoading(CHILD);
    await vi.waitFor(() => expect(shown.isReady()).toBe(true));
    requests.length = 0;

    const pending = store.revalidate(CHILD);
    expect(store.resources.get(CHILD)?.loading).toBe(false);
    await pending;
    expect(requests).toHaveLength(1);
  });

  it('reads the local database of a returning visitor', async () => {
    const { store, requests, open } = await setup({ isNew: false });
    const pending = store.revalidate(CHILD);
    open();
    await pending;

    expect(store.resources.get(CHILD)?.get(NAME)).toBe('Local');
    expect(requests).toEqual([]);
  });
});
