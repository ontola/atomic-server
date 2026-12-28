// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalizeScheme, type Store } from '@tomic/react';
import { readDriveListChanges } from '../helpers/managed/driveListChanges';
import {
  removeFromAccountList,
  restoreOnAccountList,
  useAccountDriveCatalog,
} from './useAccountDriveCatalog';

const DRIVE = 'did:ad:garden';
const account = vi.hoisted(() => ({
  signedIn: true,
  /** Cannot put back, nor name the removed drives. */
  old: false,
  /** What it answers a change with, when not 0. -1 is no answer at all. */
  fails: 0,
  markers: [] as { drive_subject: string }[],
  calls: [] as [string, unknown][],
}));
const store = vi.hoisted(() => ({
  getAgent: () => ({ subject: 'atomic:agent:me' }),
  resources: new Map(),
})) as unknown as Store;

vi.mock('@tomic/react', async importOriginal => {
  return {
    ...(await importOriginal<typeof import('@tomic/react')>()),
    useStore: () => store,
  };
});
vi.mock('../helpers/managed/driveDisplayMetadata', () => ({
  driveDisplayMetadata: async () => ({ name: 'Garden', emoji: '🌻' }),
}));
vi.mock('../helpers/managed/session', () => ({
  onManagedLogout: () => () => undefined,
}));
vi.mock('../helpers/managed/reconcile', () => ({
  evaluateIdentityReconciliation: async () => ({
    ok: true,
    managedAccount: account.signedIn && { email: 'me' },
  }),
}));
vi.mock('../helpers/managed/binding', () => ({
  readManagedAccountBinding: () => null,
}));
/** The account service: keeps markers, and names them unless it is `old`. */
vi.mock('../helpers/managed/api', () => ({
  hasManagedApi: () => true,
  managedFetch: async (path: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    const isChange = path !== '/drives/catalog';
    if (isChange || body.some((e: { drive_emoji?: string }) => e.drive_emoji))
      account.calls.push([path, body]);
    if (account.fails < 0) throw new Error('offline');
    if (isChange && account.fails)
      return new Response('', { status: account.fails });

    if (path === '/drives/restore') {
      if (account.old) return new Response('', { status: 404 });
      account.markers = account.markers.filter(
        m =>
          canonicalizeScheme(m.drive_subject) !==
          canonicalizeScheme(body.drive_subject),
      );

      return new Response(null, { status: 204 });
    }

    if (path === '/drives/remove') {
      account.markers = [
        { drive_subject: body.drive_subject, drive_name: 'Garden' } as never,
      ];
    }

    return Response.json({
      drives: [{ drive_subject: DRIVE }],
      removed: account.markers.map(m => m.drive_subject),
      ...(account.old ? {} : { removed_drives: account.markers }),
    });
  },
}));

beforeEach(() => {
  Object.assign(account, {
    signedIn: true,
    old: false,
    fails: 0,
    markers: [],
    calls: [],
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const changes = () =>
  account.calls.filter(([path]) => path !== '/drives/catalog');
/** Another list per test: equal reports share one answer. */
const show = (list: string) =>
  renderHook(() => useAccountDriveCatalog([list])).result;
const refresh = () => window.dispatchEvent(new Event('online'));

it('tells the account the name first, and never asks it to delete the backup', async () => {
  show('atomic:one');
  await removeFromAccountList(store, [DRIVE]);
  await waitFor(() => expect(changes()).toHaveLength(1));

  const about = account.calls.filter(([, body]) =>
    JSON.stringify(body).includes(DRIVE),
  );
  expect(about.slice(0, 2)).toEqual([
    [
      '/drives/catalog',
      [{ drive_subject: DRIVE, drive_name: 'Garden', drive_emoji: '🌻' }],
    ],
    ['/drives/remove', { drive_subject: DRIVE, forget_only: true }],
  ]);
});

it('asks nothing of the account of a guest', async () => {
  account.signedIn = false;
  const list = show('atomic:guest');
  await waitFor(() => expect(list.current.loading).toBe(false));
  await removeFromAccountList(store, [DRIVE]);
  restoreOnAccountList(store, 'atomic:other');
  await waitFor(() => expect(list.current.loading).toBe(false));

  expect(account.calls).toEqual([]);
});

it('takes a removed drive off the list at once, and shows it again once put back', async () => {
  const list = show('atomic:two');
  const shown = () => list.current.subjects;
  await waitFor(() => expect(shown()).toEqual(['atomic:two', DRIVE]));
  expect(list.current.canPutBack).toBe(true);

  await removeFromAccountList(store, [DRIVE]);
  await waitFor(() => expect(shown()).toEqual(['atomic:two']));
  expect(list.current.removedDrives).toMatchObject([
    { drive_subject: DRIVE, drive_name: 'Garden' },
  ]);
  await waitFor(() => expect(account.markers).toHaveLength(1));

  // The other spelling is the same drive.
  restoreOnAccountList(store, 'atomic:garden');
  await waitFor(() => expect(shown()).toEqual(['atomic:two', DRIVE]));
  await waitFor(() => expect(account.markers).toEqual([]));
  expect(list.current.removedDrives).toEqual([]);
  // The account has it, so another device can change it again.
  await waitFor(() =>
    expect(readDriveListChanges('did:ad:agent:me')).toEqual([]),
  );
});

it('keeps what was changed offline and sends the latest later', async () => {
  const list = show('atomic:three');
  await waitFor(() => expect(list.current.subjects).toContain(DRIVE));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  account.fails = -1;

  await removeFromAccountList(store, [DRIVE, 'atomic:lake']);
  restoreOnAccountList(store, 'did:ad:lake');
  await waitFor(() => expect(list.current.subjects).not.toContain(DRIVE));
  cleanup();

  // After a reload, and still offline.
  const reloaded = show('atomic:three');
  await waitFor(() => expect(reloaded.current.loading).toBe(false));
  account.fails = 0;
  account.calls = [];
  refresh();
  await waitFor(() => expect(changes()).toHaveLength(2));
  expect(changes()).toEqual([
    ['/drives/remove', { drive_subject: DRIVE, forget_only: true }],
    ['/drives/restore', { drive_subject: 'did:ad:lake' }],
  ]);
  await waitFor(() => expect(reloaded.current.removed).toEqual([DRIVE]));
});

it('sends a change again after a busy answer, not after a refusal', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  account.old = true;
  account.markers = [{ drive_subject: DRIVE }];
  account.fails = 429;
  const list = show('atomic:four');
  await waitFor(() => expect(list.current.removed).toEqual([DRIVE]));
  expect(list.current.canPutBack).toBe(false);
  expect(list.current.removedDrives).toEqual([]);

  restoreOnAccountList(store, DRIVE);
  await waitFor(() => expect(list.current.subjects).toContain(DRIVE));
  await waitFor(() => expect(changes()).toHaveLength(1));

  // An older service cannot put back: it stays on the list here.
  account.fails = 404;
  const refused = () => readDriveListChanges('atomic:agent:me')[0]?.state;
  await waitFor(() => {
    refresh();
    expect(refused()).toBe('refused');
  });
  const sent = changes().length;
  account.calls = [];
  account.markers = [{ drive_subject: DRIVE }, { drive_subject: 'atomic:x' }];
  refresh();
  await waitFor(() => expect(list.current.removed).toEqual(['atomic:x']));
  expect(sent).toBeGreaterThan(1);
  expect(changes()).toEqual([]);

  // Once the account agrees, another device can remove it again.
  account.markers = [];
  await waitFor(() => {
    refresh();
    expect(refused()).toBeUndefined();
  });
});
