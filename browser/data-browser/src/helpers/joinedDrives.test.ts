// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SaveQueuedError, type Store } from '@tomic/react';
import {
  forgetPeerLink,
  savedPeerLinks,
  savePeerLink,
} from './browserPeerSync';
import { listJoinedDrives } from './joinedDrives';

const node = vi.hoisted(() => ({
  syncs: false,
  hasDrive: vi.fn(async () => true),
}));

vi.mock('./browserPeerSync', async importOriginal => ({
  ...(await importOriginal<typeof import('./browserPeerSync')>()),
  nodeSyncsPeers: () => node.syncs,
}));
vi.mock('./driveData', async importOriginal => ({
  ...(await importOriginal<typeof import('./driveData')>()),
  embeddedNodeHasDrive: node.hasDrive,
}));

const HOME = 'atomic:home';
const DRIVE = 'atomic:shared';

let people = 0;

/** A person's device, on which the drives in `here` are stored. */
function device(here: string[], listed: string[] | undefined) {
  const agent = { subject: `atomic:agent:guest${people++}` };
  let unsaved = false;
  const home = {
    subject: HOME,
    error: undefined as Error | undefined,
    isReady: () => true,
    getSubjects: () => listed ?? [],
    push: vi.fn((_: string, drives: string[]) => {
      listed = [...(listed ?? []), ...drives];
      unsaved = true;
    }),
    hasUnsavedChanges: () => unsaved,
    save: vi.fn(async () => void (unsaved = false)),
  };
  if (!listed) home.error = new Error('Not available locally');
  const flush = vi.fn(async () => {});
  const db = {
    getResourceWithSnapshot: async (subject: string) => ({
      snapshot: here.includes(subject) ? new Uint8Array([1]) : undefined,
    }),
    flush,
  };
  const store = {
    getAgent: () => agent,
    getClientDb: () => (node.syncs ? undefined : db),
    privateDriveSubject: async () => HOME,
    getResource: async () => home,
    notifyError: vi.fn(),
  };

  const join = (expectedPeer = 'atomic:agent:host') =>
    savePeerLink(store as unknown as Store, {
      drive: DRIVE,
      room: 'a'.repeat(64),
      signalingUrl: 'wss://signal.example',
      expectedPeer,
      invitation: 'token',
    });

  return {
    here,
    home,
    flush,
    join,
    store: store as unknown as Store & {
      notifyError: typeof store.notifyError;
    },
    arrive: () => {
      home.error = undefined;
      listed = [];
    },
    list: () => listed,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  node.syncs = false;
  node.hasDrive.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it('lists a joined drive once it has arrived', async () => {
  const d = device([], ['atomic:mine']);
  d.join();
  await listJoinedDrives(d.store);
  expect(d.home.push).not.toHaveBeenCalled();

  d.here.push(DRIVE);
  await listJoinedDrives(d.store);
  expect(d.list()).toEqual(['atomic:mine', DRIVE]);
  expect(d.home.save).toHaveBeenCalledTimes(1);
  expect(d.flush.mock.invocationCallOrder[0]).toBeGreaterThan(
    d.home.save.mock.invocationCallOrder[0],
  );
});

it('lists a drive once, so the person can take it off again', async () => {
  const d = device([DRIVE], []);
  d.join();
  await listJoinedDrives(d.store);
  d.list()!.length = 0;
  await listJoinedDrives(d.store, { atOnce: true });
  expect(d.list()).toEqual([]);
  // The link itself goes on.
  expect(savedPeerLinks(d.store)).toHaveLength(1);
  forgetPeerLink(d.store, DRIVE);
  expect(savedPeerLinks(d.store)).toHaveLength(0);
});

it('does not list a drive twice under its other spelling', async () => {
  const d = device([DRIVE], ['did:ad:shared']);
  d.join();
  await listJoinedDrives(d.store);
  expect(d.home.push).not.toHaveBeenCalled();
  expect(savedPeerLinks(d.store)[0].listed).toBe(true);
});

it('leaves the list alone until the private drive is here', async () => {
  const d = device([DRIVE], undefined);
  d.join();
  await listJoinedDrives(d.store);
  expect(d.home.push).not.toHaveBeenCalled();
  expect(savedPeerLinks(d.store)[0].listed).toBeUndefined();

  d.arrive();
  vi.advanceTimersByTime(10_000);
  await listJoinedDrives(d.store);
  expect(d.list()).toEqual([DRIVE]);
});

it('says once that listing failed, and saves the change when it can', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const d = device([DRIVE], []);
  d.join();
  d.home.save.mockRejectedValue(new Error('no space'));
  await listJoinedDrives(d.store);
  vi.advanceTimersByTime(10_000);
  await listJoinedDrives(d.store);
  expect(d.home.save).toHaveBeenCalledTimes(2);
  expect(d.store.notifyError).toHaveBeenCalledTimes(1);

  // Queued for a server is saved on this device.
  d.home.save.mockRejectedValue(new SaveQueuedError());
  await listJoinedDrives(d.store, { atOnce: true });
  expect(d.list()).toEqual([DRIVE]);
  expect(savedPeerLinks(d.store)[0].listed).toBe(true);
  warn.mockRestore();
});

it('does nothing for an invite the person made', async () => {
  const d = device([DRIVE], []);
  d.join(d.store.getAgent()!.subject!.replace('atomic:', 'did:ad:'));
  await listJoinedDrives(d.store);
  expect(d.home.push).not.toHaveBeenCalled();
});

it('lists a drive that arrived in the node of the desktop app', async () => {
  node.syncs = true;
  node.hasDrive.mockResolvedValue(false);
  const d = device([], []);
  d.join();
  await listJoinedDrives(d.store);
  await listJoinedDrives(d.store);
  // Asking the node is a request, so not at every look.
  expect(node.hasDrive).toHaveBeenCalledTimes(1);

  node.hasDrive.mockResolvedValue(true);
  vi.advanceTimersByTime(10_000);
  await listJoinedDrives(d.store);
  expect(d.list()).toEqual([DRIVE]);
});
