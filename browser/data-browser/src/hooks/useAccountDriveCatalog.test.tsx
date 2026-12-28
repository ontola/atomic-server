// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import {
  removeFromAccountList,
  restoreOnAccountList,
  useAccountDriveCatalog,
} from './useAccountDriveCatalog';

const DRIVE = 'did:ad:garden';
const account = vi.hoisted(() => ({
  signedIn: true,
  old: false,
  markers: [] as { drive_subject: string }[],
  calls: [] as [string, unknown][],
}));

vi.mock('@tomic/react', async importOriginal => {
  const store = {
    getAgent: () => ({ subject: 'atomic:agent:me' }),
    resources: new Map(),
  };

  return {
    ...(await importOriginal<typeof import('@tomic/react')>()),
    useStore: () => store,
  };
});
vi.mock('../helpers/managed/driveDisplayMetadata', () => ({
  driveDisplayMetadata: async () => ({ name: 'Garden', emoji: '🌻' }),
}));
vi.mock('../helpers/managed/session', () => ({
  hasManagedSession: async () => account.signedIn,
  onManagedLogout: () => () => undefined,
}));
vi.mock('../helpers/managed/reconcile', () => ({
  evaluateIdentityReconciliation: async () => ({
    ok: true,
    managedAccount: { email: 'me' },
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
    account.calls.push([path, body]);

    if (path === '/drives/restore') {
      if (account.old) return new Response('', { status: 404 });
      account.markers = [];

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
    markers: [],
    calls: [],
  });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

const store = {} as Store;

it('tells the account the name first, and never asks it to delete the backup', async () => {
  await removeFromAccountList(store, [DRIVE]);

  expect(account.calls).toEqual([
    [
      '/drives/catalog',
      [{ drive_subject: DRIVE, drive_name: 'Garden', drive_emoji: '🌻' }],
    ],
    ['/drives/remove', { drive_subject: DRIVE, forget_only: true }],
  ]);
});

it('asks nothing of the account of a guest', async () => {
  account.signedIn = false;
  await removeFromAccountList(store, [DRIVE]);
  await restoreOnAccountList(DRIVE);

  expect(account.calls).toEqual([]);
});

it('takes a removed drive off the list at once, and shows it again once put back', async () => {
  const { result } = renderHook(() => useAccountDriveCatalog([]));
  await waitFor(() => expect(result.current.subjects).toEqual([DRIVE]));
  expect(result.current.canPutBack).toBe(true);

  const removal = removeFromAccountList(store, [DRIVE]);
  await waitFor(() => expect(result.current.subjects).toEqual([]));
  expect(result.current.removedDrives).toMatchObject([
    { drive_subject: DRIVE, drive_name: 'Garden' },
  ]);
  await removal;

  // The other spelling is the same drive.
  await restoreOnAccountList('atomic:garden');
  await waitFor(() => expect(result.current.subjects).toEqual([DRIVE]));
  expect(result.current.removedDrives).toEqual([]);
  expect(account.markers).toEqual([]);
});

it('offers no way back on an account service without one', async () => {
  account.old = true;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  account.markers = [{ drive_subject: DRIVE }];
  // Another list than above: equal reports share one answer.
  const { result } = renderHook(() => useAccountDriveCatalog(['atomic:old']));
  await waitFor(() => expect(result.current.removed).toEqual([DRIVE]));

  expect(result.current.canPutBack).toBe(false);
  expect(result.current.removedDrives).toEqual([]);
  await expect(restoreOnAccountList(DRIVE)).resolves.toBeUndefined();
});
