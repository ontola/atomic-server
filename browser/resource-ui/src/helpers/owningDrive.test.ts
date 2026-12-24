// @wc-ignore-file
import { describe, expect, it } from 'vitest';
import { core, Resource, server, Store } from '@tomic/react';
import { DRIVE_PROP, loadedOwningDrive } from './owningDrive.js';

const TABLE = 'atomic:table';
const FOLDER = 'atomic:folder';
const { parent, isA } = core.properties;

function add(store: Store, subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  store.addResource(resource);

  return resource;
}

function storeIn(drive: string) {
  const store = new Store({ serverUrl: 'http://localhost:9883' });
  store.setDrive(drive);

  return store;
}

// `findOwningDrive` and the hook are tested through the app page that waits
// for them, in data-browser's `AppPage.test.tsx`.
describe('loadedOwningDrive', () => {
  it('lets the loaded parents decide over the stamp', () => {
    const store = storeIn('atomic:open');
    add(store, 'atomic:a', { [isA]: [server.classes.drive] });
    add(store, FOLDER, { [parent]: 'atomic:a' });
    const table = add(store, TABLE, { [parent]: FOLDER, [DRIVE_PROP]: 'x:b' });

    expect(loadedOwningDrive(store, table)).toBe('atomic:a');
  });

  it('uses the stamp nearest the root when a parent is not loaded', () => {
    const store = storeIn('atomic:open');
    const table = add(store, TABLE, {
      [parent]: FOLDER,
      [DRIVE_PROP]: 'did:ad:b',
    });
    expect(loadedOwningDrive(store, table)).toBe('did:ad:b');

    add(store, FOLDER, { [parent]: 'atomic:up', [DRIVE_PROP]: 'atomic:a' });
    expect(loadedOwningDrive(store, table)).toBe('atomic:a');
  });

  it('is undefined when nothing is known', () => {
    const store = storeIn('atomic:open');

    expect(
      loadedOwningDrive(store, add(store, TABLE, { [parent]: FOLDER })),
    ).toBeUndefined();
    expect(
      loadedOwningDrive(store, add(store, 'atomic:loose', {})),
    ).toBeUndefined();
  });

  it('answers in the spelling in use, so a query keeps its key', () => {
    const store = storeIn('did:ad:open');
    add(store, 'atomic:a', { [isA]: [server.classes.drive] });

    expect(
      loadedOwningDrive(store, add(store, TABLE, { [parent]: 'atomic:open' })),
    ).toBe('did:ad:open');
    expect(
      loadedOwningDrive(
        store,
        add(store, 'atomic:other', {
          [parent]: 'atomic:a',
          [DRIVE_PROP]: 'did:ad:a',
        }),
      ),
    ).toBe('did:ad:a');
  });
});
