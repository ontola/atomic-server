import { beforeEach, expect, it, vi } from 'vitest';
import { core, Resource, server, Store } from '@tomic/react';
import { runViewQuery } from '@helpers/extensions/viewQuery';
import { handleRequest, type HostRequest } from './hostStore';

vi.mock('@helpers/extensions/viewQuery', async original => ({
  ...(await original<typeof import('@helpers/extensions/viewQuery')>()),
  runViewQuery: vi.fn(async () => []),
}));

const APP_DRIVE = 'atomic:appDrive';
const TABLE_DRIVE = 'atomic:tableDrive';
const APP = 'atomic:app';
const TABLE = 'atomic:table';

let store: Store;

const query = {
  __atomic: true,
  id: 1,
  op: 'query',
  property: core.properties.parent,
  value: TABLE,
} as HostRequest;

const searchedDrive = () => vi.mocked(runViewQuery).mock.lastCall?.[2];

beforeEach(() => {
  vi.mocked(runViewQuery).mockClear();
  store = new Store({ serverUrl: 'http://localhost:9883' });
  store.setDrive('atomic:openDrive');

  const add = (subject: string, property: string, value: unknown) => {
    const resource = new Resource(subject);
    resource.applyHydratedValues([[property, value]] as never);
    store.addResource(resource);
  };

  add(APP_DRIVE, core.properties.isA, [server.classes.drive]);
  add(TABLE_DRIVE, core.properties.isA, [server.classes.drive]);
  add(APP, core.properties.parent, APP_DRIVE);
  add(TABLE, core.properties.parent, TABLE_DRIVE);
});

it("searches the app's own drive on the app's page", async () => {
  await handleRequest(store, APP, APP_DRIVE, { ...query, value: APP });
  expect(searchedDrive()).toBe(APP_DRIVE);
});

it("searches the table's drive when the app is a tab of that table", async () => {
  await handleRequest(store, APP, APP_DRIVE, query, TABLE);
  expect(searchedDrive()).toBe(TABLE_DRIVE);
});
