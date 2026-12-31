import { describe, expect, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { Collection } from './collection.js';
import { core, dataBrowser } from './index.js';
import { Resource } from './resource.js';
import { Store } from './store.js';

const DRIVE = 'atomic:drive';
const FOLDER = 'atomic:folder';
const { sortOrder } = dataBrowser.properties;

/** A collection of the children of a folder, on a local database that answers
 *  `db.answer` as it was when asked, once `db.pending` resolves. */
async function openFolder(answer: string[]) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.registerUnhostedDrive(DRIVE);
  const db = { answer, pending: Promise.resolve() };
  store.setClientDb({
    isReady: true,
    waitForReady: async () => true,
    query: async () => {
      const subjects = [...db.answer];
      await db.pending;

      return { subjects, count: subjects.length };
    },
    putResourceWithSnapshot: async () => undefined,
    putLoroSnapshot: async () => undefined,
    removeResource: async () => undefined,
  } as unknown as ClientDbWorker);

  const child = (subject: string, parent: string, order: number) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues([
      [core.properties.parent, parent],
      [sortOrder, order],
    ]);
    store.addResource(resource);

    return resource;
  };

  child('atomic:a', FOLDER, 1);
  child('atomic:c', FOLDER, 3);

  const build = () =>
    new Collection(store, 'https://example.com', {
      page_size: '30',
      include_nested: false,
      property: core.properties.parent,
      value: FOLDER,
      drive: DRIVE,
      sort_by: sortOrder,
    });
  const collection = build();
  await collection.waitForReady();

  const move = (
    target: Collection,
    subject: string,
    parent: string,
    order: number,
  ) => target.applyResourceChange(subject, child(subject, parent, order));

  /** Holds back answers until the returned function is called. */
  const holdAnswers = () => {
    let release!: () => void;
    db.pending = new Promise(resolve => {
      release = resolve;
    });

    return release;
  };

  return { store, db, build, collection, move, holdAnswers };
}

async function expectMembers(collection: Collection, members: string[]) {
  expect(await collection.getMembersOnPage(0)).toEqual(members);
  expect(collection.totalMembers).toBe(members.length);
}

describe('a collection whose members move', () => {
  it('takes back a member that left', async () => {
    const { collection, move } = await openFolder(['atomic:a', 'atomic:c']);

    expect(move(collection, 'atomic:a', DRIVE, 1)).toBe('member-removed');
    expect(move(collection, 'atomic:a', FOLDER, 1)).toBe('member-added');
    await expectMembers(collection, ['atomic:a', 'atomic:c']);
  });

  it('tells its listeners when a refresh lands, whoever asked for it', async () => {
    const { store, db, collection } = await openFolder(['atomic:a']);
    const listener = vi.fn();
    const off = collection.onRefreshed(listener);

    db.answer = ['atomic:a', 'atomic:c'];
    store.notifyBulkApplied();
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    await expectMembers(collection, ['atomic:a', 'atomic:c']);

    off();
    await collection.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('does not take back a member that left while a refresh was pending', async () => {
    const { collection, move, holdAnswers } = await openFolder([
      'atomic:a',
      'atomic:c',
    ]);
    const release = holdAnswers();
    const refreshing = collection.refresh();

    expect(move(collection, 'atomic:a', DRIVE, 1)).toBe('member-removed');
    await expectMembers(collection, ['atomic:c']);

    // This answer is older than the move.
    release();
    await refreshing;
    await expectMembers(collection, ['atomic:c']);

    expect(move(collection, 'atomic:a', FOLDER, 1)).toBe('member-added');
    await expectMembers(collection, ['atomic:a', 'atomic:c']);
  });

  it('drops a member deleted while a refresh was pending, for good', async () => {
    const { store, collection, holdAnswers } = await openFolder([
      'atomic:a',
      'atomic:c',
    ]);
    const release = holdAnswers();
    const refreshing = collection.refresh();
    store.removeResource('atomic:a');

    expect(collection.applyResourceChange('atomic:a', undefined)).toBe(
      'member-removed',
    );
    await expectMembers(collection, ['atomic:c']);

    release();
    await refreshing;
    await expectMembers(collection, ['atomic:c']);
  });

  it('drops old members when a refresh answers empty, but keeps the new one', async () => {
    const { db, collection, move, holdAnswers } = await openFolder([
      'atomic:a',
      'atomic:c',
    ]);
    db.answer = [];
    const release = holdAnswers();
    const refreshing = collection.refresh();
    move(collection, 'atomic:b', FOLDER, 2);
    release();
    await refreshing;
    await expectMembers(collection, ['atomic:b']);
  });

  it('builds on an earlier list while it loads, without changing that list', async () => {
    const { build, collection, move, holdAnswers } = await openFolder([
      'atomic:a',
      'atomic:c',
    ]);
    holdAnswers();
    const reopened = build();
    reopened.startFrom(collection);

    expect(move(reopened, 'atomic:b', FOLDER, 2)).toBe('member-added');
    await expectMembers(reopened, ['atomic:a', 'atomic:b', 'atomic:c']);
    await expectMembers(collection, ['atomic:a', 'atomic:c']);
  });
});
