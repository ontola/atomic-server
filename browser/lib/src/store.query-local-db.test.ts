import { afterEach, describe, it, vi } from 'vitest';
import type { ClientDbQueryResult, ClientDbWorker } from './client-db.js';
import { Store } from './store.js';

const answer = (subject: string): ClientDbQueryResult => ({
  subjects: [subject],
  resources: [],
  count: 1,
});

/** A database that is still opening, until `open` is called. */
function openingDb(subject: string) {
  let open: (ready: boolean) => void = () => {};
  const opened = new Promise<boolean>(resolve => {
    open = resolve;
  });
  const query = vi.fn(async () => answer(subject));
  const db = {
    isReady: false,
    waitForReady: () => opened,
    query,
  } as unknown as ClientDbWorker;

  return { db, open, query };
}

describe('queryLocalDb while the database is replaced', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('has no answer, and no warning, when the database is detached while it opens', async ({
    expect,
  }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new Store({ connect: false });
    const { db, open, query } = openingDb('atomic:old');
    store.setClientDb(db);

    const result = store.queryLocalDb({ property: 'https://example.com/p' });
    store.setClientDb(undefined);
    open(true);

    expect(await result).toBeNull();
    expect(query).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('asks the next database once that one is open', async ({ expect }) => {
    const store = new Store({ connect: false });
    const first = openingDb('atomic:old');
    const second = openingDb('atomic:new');
    store.setClientDb(first.db);

    const result = store.queryLocalDb({ property: 'https://example.com/p' });
    store.setClientDb(second.db);
    first.open(false);
    await Promise.resolve();
    expect(second.query).not.toHaveBeenCalled();
    second.open(true);

    expect((await result)?.subjects).toEqual(['atomic:new']);
    expect(first.query).not.toHaveBeenCalled();
  });
});

describe('computeDriveSyncState while the database opens', () => {
  it('lets the reads that waited for the database go before its scan', async ({
    expect,
  }) => {
    const store = new Store({ connect: false });
    const { db, open } = openingDb('atomic:row');
    const asked: string[] = [];
    Object.assign(db, {
      query: async () => {
        asked.push('query');

        return answer('atomic:row');
      },
      getVersionVectorsForDrive: async () => {
        asked.push('scan');

        return {};
      },
    });
    store.setClientDb(db);

    const sync = store.computeDriveSyncState('atomic:drive');
    // A list has more steps than the sync between "open" and its query.
    const list = (async () => {
      await db.waitForReady();
      for (let i = 0; i < 20; i++) await Promise.resolve();

      return store.queryLocalDb({ property: 'https://example.com/p' });
    })();
    Object.assign(db, { isReady: true });
    open(true);
    await Promise.all([sync, list]);

    expect(asked).toEqual(['query', 'scan']);
  });
});
