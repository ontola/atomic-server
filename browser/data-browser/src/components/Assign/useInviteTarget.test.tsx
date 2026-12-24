// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook } from '@testing-library/react';
import {
  core,
  dataBrowser,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useInviteTarget } from './useInviteTarget';

const task = 'https://example.com/task';
const drive = 'https://example.com/drive';

const mocks = vi.hoisted(() => ({
  writable: [] as string[],
  home: undefined as string | undefined,
  loading: false,
  onDevices: false,
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useCanWrite: (resource: Resource) =>
    mocks.writable.includes(resource.subject),
}));
vi.mock('../../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({
    privateDrive: mocks.home,
    loading: mocks.loading,
  }),
}));
vi.mock('../Share/useDriveOnlyOnDevices', () => ({
  useDriveOnlyOnDevices: () => mocks.onDevices,
}));

beforeEach(() => {
  mocks.writable = [task, drive];
  mocks.home = 'https://example.com/home';
  mocks.loading = false;
  mocks.onDevices = false;
});
afterEach(cleanup);

async function target({
  about,
  isA = [],
  ...options
}: {
  part?: boolean;
  subject?: string;
  about?: string;
  isA?: string[];
} = {}) {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  store.injectFetch(async () => {
    throw new Error('Unexpected network access');
  });

  for (const [subject, classes] of [
    [task, isA],
    [drive, [server.classes.drive]],
  ] as const) {
    const resource = new Resource(subject);
    resource.setStore(store);
    await resource.set(core.properties.isA, [...classes], false);
    if (about && subject === task)
      await resource.set(dataBrowser.properties.about, about, false);
    resource.loading = false;
    store.addResource(resource);
  }

  const { result } = renderHook(
    () => useInviteTarget({ subject: task, part: false, drive, ...options }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreContext.Provider value={store}>{children}</StoreContext.Provider>
      ),
    },
  );
  const found = result.current;
  if (!found) return undefined;

  return found.kind === 'blocked'
    ? found.reason
    : [found.kind, found.target.subject];
}

it('shares only the task when a server holds the drive', async () => {
  expect(await target()).toEqual(['resource', task]);
  // Even in the personal drive: nothing else of it is shared.
  mocks.home = drive;
  expect(await target()).toEqual(['resource', task]);
});

it('shares the whole drive when no server holds it', async () => {
  mocks.onDevices = true;
  expect(await target()).toEqual(['drive', drive]);
});

it('never offers the personal drive as a whole', async () => {
  mocks.home = drive;
  mocks.onDevices = true;
  expect(await target()).toBe('personal');
  mocks.onDevices = false;
  expect(await target({ subject: drive })).toBe('personal');
  mocks.home = undefined;
  mocks.loading = true;
  expect(await target({ subject: drive })).toBeUndefined();
});

it('offers nothing for part of a page or without write rights', async () => {
  expect(await target({ part: true })).toBe('part');
  mocks.writable = [drive];
  expect(await target()).toBe('read-only');
  mocks.writable = [task];
  mocks.onDevices = true;
  expect(await target()).toBe('read-only');
});

it.each([
  ['checklist item', 'did:ad:document'],
  ['comment', 'did:ad:page#0abc'],
])('offers nothing for the existing task of a %s', async (_, about) => {
  expect(await target({ about })).toBe('part');
  mocks.onDevices = true;
  expect(await target({ about })).toBe('part');
});

it('shares a row that is about something, as it has its own page', async () => {
  const isA = ['https://example.com/class'];
  expect(await target({ about: 'did:ad:document', isA })).toEqual([
    'resource',
    task,
  ]);
});
