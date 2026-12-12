import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store, Resource, core } from './index.js';
import { testStore } from './test-store.js';

const drive = 'atomic:work';
const legacy = 'did:ad:work';
const other = 'atomic:personal';

afterEach(() => vi.restoreAllMocks());

describe('per-drive sync status', () => {
  it.each([false, true])(
    'remembers only the confirmed sync for this server, drive and agent (desktop = %s)',
    async requireOnlineWrites => {
      const { store } = await testStore({ requireOnlineWrites });
      const agent = store.getAgent();
      const serverUrl = store.getServerUrl();
      const success = { count: 15, timestamp: Date.now() };
      store.finishDriveSync(legacy, success.count, success.timestamp);
      store.startDriveSync(drive);
      expect(store.getDriveSyncStatus(legacy)).toMatchObject({
        syncing: true,
        lastSuccessfulSync: success,
      });
      store.failDriveSync(drive, 'Disk full');
      expect(store.getDriveSyncStatus(legacy)).toMatchObject({
        syncing: false,
        lastSuccessfulSync: success,
        error: { message: 'Disk full' },
      });
      expect(store.hasCompletedDriveSyncFor(drive)).toBe(false);

      const reopened = new Store({
        agent,
        serverUrl,
        connect: false,
        requireOnlineWrites,
      });
      reopened.setDrive(drive);
      expect(reopened.getDriveSyncStatus(drive).lastSuccessfulSync).toEqual({
        drive,
        ...success,
      });
      expect(
        reopened.getDriveSyncStatus(other).lastSuccessfulSync,
      ).toBeUndefined();
      // A receipt is history. The new connection still needs to check its index.
      expect(reopened.getSyncStatus().serverConnected).toBe(false);
      expect(reopened.getSyncStatus().lastDriveSync).toBeUndefined();
      expect(reopened.hasCompletedDriveSyncFor(legacy)).toBe(false);
      reopened.setServerUrl('https://other.example', { connect: false });
      expect(
        reopened.getDriveSyncStatus(drive).lastSuccessfulSync,
      ).toBeUndefined();
      reopened.setServerUrl(serverUrl, { connect: false });
      reopened.setAgent((await testStore()).store.getAgent());
      expect(
        reopened.getDriveSyncStatus(drive).lastSuccessfulSync,
      ).toBeUndefined();
      reopened.setAgent(undefined);
      expect(
        reopened.getDriveSyncStatus(drive).lastSuccessfulSync,
      ).toBeUndefined();
      reopened.setAgent(agent);
      expect(
        reopened.getDriveSyncStatus(legacy).lastSuccessfulSync,
      ).toMatchObject(success);
    },
  );

  it('keeps the previous success when a later round disconnects or storage fails', async () => {
    const { store } = await testStore();
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    store.finishDriveSync(drive, 4, 123);
    store.startDriveSync(legacy);
    store.setServerConnected(false);
    expect(store.getDriveSyncStatus(drive)).toMatchObject({
      lastSuccessfulSync: { count: 4, timestamp: 123 },
      syncing: false,
    });
    expect(store.hasCompletedDriveSyncFor(legacy)).toBe(false);
    vi.spyOn(localStorage, 'getItem').mockReturnValue('{');
    expect(store.getDriveSyncStatus(other).lastSuccessfulSync).toBeUndefined();
  });

  it('counts unique subjects using the stable drive or parent, separately from blocked saves', async () => {
    const { store } = await testStore();
    store.setServerConnected(false);
    store.setDrive(other);
    const child = new Resource('atomic:child');
    child.setStore(store);
    child.applyHydratedValues([
      ['https://atomicdata.dev/properties/drive', legacy],
      [core.properties.parent, other],
    ]);
    store.addResource(child);
    const second = new Resource('atomic:second');
    second.setStore(store);
    second.applyHydratedValues([[core.properties.parent, legacy]]);
    store.addResource(second);
    const scheduler = store.createSaveScheduler(child);
    scheduler.schedule(60_000);

    try {
      expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBe(1);
      store.outbox.markDirty(child.subject);
      store.outbox.markDirty(second.subject);
      store.outbox.markDirty(other);
      store.outbox.getEntry(second.subject)!.blocked = true;
      const snapshot = store.getSyncStatus();
      expect(store.getDriveSyncStatus(legacy, snapshot)).toMatchObject({
        pendingDirtyCount: 1,
        blockedCount: 1,
      });
      expect(store.getDriveSyncStatus(other, snapshot)).toMatchObject({
        pendingDirtyCount: 1,
        blockedCount: 0,
      });
      scheduler.cancel();
      store.outbox.clearDirty(child.subject);
      expect(store.getDriveSyncStatus(drive)).toMatchObject({
        pendingDirtyCount: 0,
        blockedCount: 1,
      });
      store.setAgent(undefined);
      expect(store.getDriveSyncStatus(drive, snapshot)).toMatchObject({
        pendingDirtyCount: 0,
        blockedCount: 0,
      });
    } finally {
      scheduler.cancel();
    }
  });

  it('does not present a missing queue or an unknown parent as settled', () => {
    const store = new Store();
    store.outbox.expectDatabase();
    expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBeUndefined();
    store.outbox.databaseUnavailable(undefined);
    expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBe(0);
    store.outbox.markDirty('atomic:unloaded');
    expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBeUndefined();
    store.outbox.discard('atomic:unloaded');
  });

  it('resolves mixed aliases through loaded folders without loading a missing parent', async () => {
    const { store } = await testStore();
    store.setServerConnected(false);
    const child = new Resource('atomic:child');
    child.setStore(store);
    child.applyHydratedValues([[core.properties.parent, 'did:ad:folder']]);
    store.addResource(child);
    store.outbox.markDirty(child.subject);
    const fetch = vi.spyOn(store, 'getResource');
    expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();

    const folder = new Resource('atomic:folder');
    folder.setStore(store);
    folder.applyHydratedValues([[core.properties.parent, legacy]]);
    store.addResource(folder);
    expect(store.getDriveSyncStatus(drive).pendingDirtyCount).toBe(1);
    store.outbox.discard(child.subject);
  });

  it('never restores live history for in-memory sessions', async () => {
    const { store } = await testStore({ inMemory: true });
    store.finishDriveSync(drive, 4, Date.now());
    const reopened = new Store({
      agent: store.getAgent(),
      serverUrl: store.getServerUrl(),
      connect: false,
    });
    expect(
      reopened.getDriveSyncStatus(drive).lastSuccessfulSync,
    ).toBeUndefined();
  });
});
