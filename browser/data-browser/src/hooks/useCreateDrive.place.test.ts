// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActionsHost } from '../embed/hostActions';
import { DriveStayedHereError, useCreateDrive } from './useCreateDrive';

const DRIVE = 'atomic:new';
const SERVER = 'https://a.example';

const { navigate, setDrive, store } = vi.hoisted(() => ({
  navigate: vi.fn(),
  setDrive: vi.fn(),
  store: {
    noServer: false,
    createDrive: vi.fn(),
    notifyResourceManuallyCreated: vi.fn(),
    getClientDb: () => undefined,
  },
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => store,
  useResources: () => new Map(),
}));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: undefined, setDrive }),
}));
vi.mock('./useSavedDrives', () => ({ useSavedDrives: () => [[]] }));
vi.mock('./useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => navigate,
}));
vi.mock('../chunks/Templates/prepareTemplateDrive', () => ({
  prepareTemplateDrive: async () => undefined,
}));

const create = (place: string) =>
  renderHook(() => useCreateDrive()).result.current(place);
const request = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', request);
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://portal.example');
  store.noServer = false;
  store.createDrive.mockResolvedValue({ subject: DRIVE });
});

afterEach(() => {
  setActionsHost(undefined);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('makes a Cloud Server drive on this device and only opens its Sync page', async () => {
  await create('cloud');

  expect(store.createDrive).toHaveBeenCalledWith('My drive', {
    personal: false,
    unhosted: true,
  });
  expect(navigate.mock.calls).toEqual([
    [
      {
        to: `/app/settings?section=sync&drive=${encodeURIComponent(DRIVE)}`,
        replace: undefined,
      },
    ],
  ]);
  // No enrollment, no checkout: the account service hears nothing of it.
  expect(request).not.toHaveBeenCalled();
});

it('has the app put the drive on the chosen server', async () => {
  store.noServer = true;
  const call = vi.fn().mockResolvedValue(true);
  setActionsHost({ call });
  await create(SERVER);

  expect(store.createDrive).toHaveBeenCalledWith('My drive', {
    personal: false,
  });
  expect(call.mock.calls).toEqual([['putDriveOnServer', [DRIVE, SERVER]]]);
  expect(navigate).toHaveBeenCalledOnce();
});

it('says that the drive is on this device when the server does not take it', async () => {
  store.noServer = true;
  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('Not allowed')) });
  const error = await create(SERVER).catch(e => e);

  expect(error).toBeInstanceOf(DriveStayedHereError);
  expect(error.drive.subject).toBe(DRIVE);
  expect(error.message).toBe(
    'The drive is on this device. It could not be put on a.example: Not allowed',
  );
  expect(navigate).not.toHaveBeenCalled();
});

it('leaves the servers alone when the app keeps the drive on the device', async () => {
  store.noServer = true;
  const call = vi.fn();
  setActionsHost({ call });
  await create('device');

  expect(call).not.toHaveBeenCalled();
  expect(navigate).toHaveBeenCalledOnce();
});
