import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';

const net = vi.hoisted(() => ({
  account: vi.fn(),
  enrollments: vi.fn(),
  directory: vi.fn(),
  announced: vi.fn(),
  genesis: vi.fn(),
}));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  readDriveOrigins: net.announced,
}));
vi.mock('./session', async importOriginal => ({
  ...(await importOriginal<typeof import('./session')>()),
  getManagedAccount: net.account,
}));
vi.mock('./enrollmentApi', () => ({ getManagedEnrollments: net.enrollments }));
vi.mock('./api', async importOriginal => ({
  ...(await importOriginal<typeof import('./api')>()),
  hasManagedApi: () => true,
  getManagedApiBase: () => 'https://app.example/api',
}));
vi.mock('./desktopDrive', async importOriginal => ({
  ...(await importOriginal<typeof import('./desktopDrive')>()),
  directoryHost: net.directory,
}));
vi.mock('../discoverHomeServer', async importOriginal => ({
  ...(await importOriginal<typeof import('../discoverHomeServer')>()),
  serverServesGenesis: net.genesis,
}));

import { rememberOriginWithoutNode } from '../originNode';
import { accountHostsDrive, settleDriveInView } from './arrivedDrive';

const APP = 'https://app.example';
const NODE = 'https://node.example';
const DRIVE = 'atomic:drive';
let count = 0;

function storeAt(url = APP, known?: string) {
  const agent = { subject: `atomic:agent:${count++}` };
  let unhosted = false;
  let current = url;

  return {
    getAgent: () => agent,
    getDrive: () => DRIVE,
    getServerUrl: () => current,
    setServerUrl: vi.fn((next: string) => (current = next)),
    getKnownDriveServer: () => known,
    setDriveServer: vi.fn((_drive: string, next: string) => (known = next)),
    isUnhostedDrive: () => unhosted,
    registerUnhostedDrive: vi.fn(() => (unhosted = true)),
  };
}

const settle = (store: ReturnType<typeof storeAt>, own = true) =>
  settleDriveInView(store as unknown as Store, () => own);

const enrollment = (more = {}) => ({
  drive_subject: 'did:ad:drive',
  status: 'Active',
  resource_count: 3,
  http_origin: NODE,
  ...more,
});

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  rememberOriginWithoutNode(APP);
  net.account.mockReset().mockResolvedValue({ email: 'a@example.com' });
  net.enrollments.mockReset().mockResolvedValue([]);
  net.directory.mockReset().mockResolvedValue(undefined);
  net.announced.mockReset().mockResolvedValue([]);
  net.genesis.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  rememberOriginWithoutNode(undefined);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('marks a drive unhosted once everything says that no server has it', async () => {
  const store = storeAt();
  await settle(store);
  expect(store.registerUnhostedDrive).toHaveBeenCalledExactlyOnceWith(DRIVE);

  // Without an account the directory and the relay are enough.
  net.account.mockResolvedValue(null);
  net.enrollments.mockRejectedValue(new Error('Signed out'));
  const guest = storeAt();
  await settle(guest);
  expect(guest.registerUnhostedDrive).toHaveBeenCalledOnce();
});

it.each([
  ['the session', () => net.account.mockRejectedValue(new Error('offline'))],
  ['the list', () => net.enrollments.mockRejectedValue(new Error('500'))],
  ['the directory', () => net.directory.mockRejectedValue(new Error('500'))],
  ['the relay', () => net.announced.mockRejectedValue(new Error('timeout'))],
])('leaves it undecided when %s gives no answer', async (_name, fail) => {
  fail();
  const store = storeAt();
  await settle(store);
  expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  expect(store.setDriveServer).not.toHaveBeenCalled();
});

it.each([
  [
    'a suspended placement',
    () => net.enrollments.mockResolvedValue([enrollment({ status: 'Paused' })]),
  ],
  ['a host out of reach', () => net.directory.mockResolvedValue({})],
  [
    'an announced server that does not answer',
    () => {
      net.announced.mockResolvedValue([NODE]);
      net.genesis.mockResolvedValue(false);
    },
  ],
])('leaves it undecided with %s', async (_name, arrange) => {
  arrange();
  const store = storeAt();
  await settle(store);
  expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  expect(store.setDriveServer).not.toHaveBeenCalled();
});

it.each([
  ['the account', () => net.enrollments.mockResolvedValue([enrollment()])],
  ['the directory', () => net.directory.mockResolvedValue({ origin: NODE })],
  ['the relay', () => net.announced.mockResolvedValue([NODE])],
])('connects it to the server that %s names', async (_name, arrange) => {
  arrange();
  const store = storeAt();
  await settle(store);
  expect(store.setDriveServer).toHaveBeenCalledExactlyOnceWith(DRIVE, NODE);
  expect(store.setServerUrl).toHaveBeenCalledExactlyOnceWith(NODE);
  expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
});

it('asks again after a while, and never when there is nothing to decide', async () => {
  vi.useFakeTimers();
  net.announced.mockRejectedValueOnce(new Error('timeout'));
  const store = storeAt();
  await settle(store);
  await settle(store);
  expect(net.announced).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(60_000);
  await settle(store);
  expect(store.registerUnhostedDrive).toHaveBeenCalledOnce();
  net.announced.mockClear();
  net.account.mockClear();

  vi.advanceTimersByTime(60_000);
  await settle(store);
  await settle(storeAt(), false);
  await settle(storeAt(APP, NODE));
  await settle(storeAt(NODE));
  expect(net.account).not.toHaveBeenCalled();
  expect(net.announced).not.toHaveBeenCalled();
});

it('does not mark a drive that got a server while it was asking', async () => {
  const store = storeAt();
  net.announced.mockImplementation(async () => {
    store.setDriveServer(DRIVE, NODE);

    return [];
  });
  await settle(store);
  expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
});

it('knows which drives the account hosts, with one request for a list', async () => {
  net.enrollments.mockResolvedValue([enrollment()]);
  expect(await accountHostsDrive('atomic:agent:list', DRIVE)).toBe(true);
  expect(await accountHostsDrive('atomic:agent:list', 'atomic:b')).toBe(false);
  expect(net.enrollments).toHaveBeenCalledOnce();
  net.enrollments.mockRejectedValue(new Error('500'));
  expect(await accountHostsDrive('atomic:agent:failed', DRIVE)).toBe(false);
});
