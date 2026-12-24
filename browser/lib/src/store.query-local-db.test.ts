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
