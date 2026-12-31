import { describe, expect, it } from 'vitest';
import type { Store, StoreSyncStatus } from '@tomic/lib';
import {
  deriveNodeStatuses,
  driveContents,
  currentDriveSync,
  currentDriveValue,
  driveHostedByNode,
  driveUnhostedOnProvider,
  hasHostedDriveConnection,
  shouldAutoEnroll,
} from './driveSyncStatus';

describe('drive-specific server status', () => {
  it('does not reuse another drive synchronization', () => {
    const status = {
      drive: 'did:ad:personal',
      serverConnected: true,
      pendingDirtyCount: 0,
      syncInProgress: false,
      lastDriveSync: { drive: 'did:ad:work', count: 28, timestamp: 100 },
    } as StoreSyncStatus;
    expect(deriveNodeStatuses(status, false).server).toBe('unknown');
  });

  it('does not claim "in sync" while a refused edit or file is waiting', () => {
    const status = {
      drive: 'did:ad:work',
      serverConnected: true,
      pendingDirtyCount: 0,
      blockedCount: 1,
      syncInProgress: false,
      lastDriveSync: { drive: 'did:ad:work', count: 28, timestamp: 100 },
    } as StoreSyncStatus;
    expect(deriveNodeStatuses(status, false).server).toBe('synced');
    expect(deriveNodeStatuses(status, true).server).toBe('unsynced');
  });
});

describe('what an empty list in a drive means', () => {
  const drive = 'https://node.example/drive';
  // The store of someone who may read only a part of the drive: its finished
  // sync does not count as a complete one.
  const store = {
    hasServer: true,
    getServerUrl: () => 'https://node.example',
    isUnhostedDrive: () => false,
    isLiveSyncedDrive: () => true,
    hasCompletedDriveSyncFor: () => false,
    normalizeSubject: (subject: string) => subject,
    outbox: { getEntry: () => undefined },
  } as unknown as Store;
  const status = (over: Partial<StoreSyncStatus>) =>
    ({ drive, serverConnected: true, ...over }) as StoreSyncStatus;
  const synced = { drive, count: 3, timestamp: 100 };

  it('waits for the first sync', () => {
    expect(driveContents(store, drive, status({}))).toBe('starting');
    expect(
      driveContents(store, drive, status({ serverConnected: false })),
    ).toBe('unreachable');
  });

  it('is known after the sync of a partly readable drive', () => {
    const lastDriveSync = synced as StoreSyncStatus['lastDriveSync'];

    for (const serverConnected of [true, false])
      expect(
        driveContents(store, drive, status({ lastDriveSync, serverConnected })),
      ).toBe('known');
  });

  it('does not take the sync of another drive for its own', () => {
    const other = 'https://node.example/other';
    const lastDriveSync = {
      ...synced,
      drive: other,
    } as StoreSyncStatus['lastDriveSync'];

    expect(
      driveContents(
        store,
        drive,
        status({ drive: other, lastDriveSync, serverConnected: false }),
      ),
    ).toBe('unreachable');
  });
});

describe('Cloud Server requires evidence for the selected drive', () => {
  it('does not call a global managed connection hosting', () => {
    expect(hasHostedDriveConnection(true, true, false, undefined)).toBe(false);
    expect(hasHostedDriveConnection(false, true, true, 28)).toBe(false);
  });

  it('requires enrollment and a populated remote copy to claim hosting', () => {
    expect(hasHostedDriveConnection(true, true, true, undefined)).toBe(false);
    expect(hasHostedDriveConnection(true, true, false, 28)).toBe(false);
    expect(hasHostedDriveConnection(true, false, true, 28)).toBe(false);
    expect(hasHostedDriveConnection(true, true, null, 28)).toBe(false);
    expect(hasHostedDriveConnection(true, true, true, 28)).toBe(true);
  });

  it('discards usage or enrollment from another drive or server immediately', () => {
    const state = { drive: 'work', server: 'node1', value: true };
    expect(currentDriveValue(state, 'personal', 'node1')).toBeNull();
    expect(currentDriveValue(state, 'work', 'node2')).toBeNull();
    expect(currentDriveValue(state, 'work', 'node1')).toBe(true);
  });

  it('only exposes the current drive sync timestamp', () => {
    const status = {
      drive: 'personal',
      lastDriveSync: { drive: 'work', count: 28, timestamp: 100 },
    } as StoreSyncStatus;
    expect(currentDriveSync(status)).toBeUndefined();
    expect(currentDriveSync({ ...status, drive: 'work' })?.timestamp).toBe(100);
  });
});

describe('driveHostedByNode', () => {
  const synced = {
    drive: 'did:ad:ontola',
    serverConnected: true,
    pendingDirtyCount: 0,
    syncInProgress: false,
    lastDriveSync: { drive: 'did:ad:ontola', count: 12, timestamp: 100 },
  } as StoreSyncStatus;
  const hosted = {
    managed: true,
    liveSyncedDrive: true,
    refusedByServer: false,
    status: synced,
    resourceCount: 12,
  };

  it('sees a drive synced with a managed node as hosted, with no account', () => {
    expect(driveHostedByNode(hosted)).toBe(true);
  });

  it('does not count a self-hosted node', () => {
    expect(driveHostedByNode({ ...hosted, managed: false })).toBe(false);
  });

  it('does not wait for this device to finish its first sync', () => {
    expect(
      driveHostedByNode({
        ...hosted,
        status: {
          ...synced,
          lastDriveSync: { drive: 'did:ad:other', count: 3, timestamp: 1 },
        },
      }),
    ).toBe(true);
  });

  it('does not count a refused, offline or empty drive', () => {
    expect(driveHostedByNode({ ...hosted, refusedByServer: true })).toBe(false);
    expect(
      driveHostedByNode({
        ...hosted,
        status: { ...synced, serverConnected: false },
      }),
    ).toBe(false);
    expect(driveHostedByNode({ ...hosted, resourceCount: 0 })).toBe(false);
  });

  it('trusts the node saying the drive is enrolled, whatever the count', () => {
    expect(
      driveHostedByNode({ ...hosted, enrolled: true, resourceCount: 0 }),
    ).toBe(true);
  });

  it('does not call a drive hosted when the node says it is not enrolled', () => {
    // The plan was switched off but the data stayed on the node.
    expect(driveHostedByNode({ ...hosted, enrolled: false })).toBe(false);
  });

  it('falls back to the data inference on a node that does not say', () => {
    expect(driveHostedByNode({ ...hosted, enrolled: undefined })).toBe(true);
    expect(
      driveHostedByNode({ ...hosted, enrolled: undefined, resourceCount: 0 }),
    ).toBe(false);
  });
});

describe('shouldAutoEnroll', () => {
  const base = {
    accountEnrolled: true,
    nodeInfoLoaded: true,
    currentServerManaged: false,
    paidPlanActive: false,
  };

  it('does not re-enroll before the server said whether it is managed', () => {
    expect(shouldAutoEnroll({ ...base, nodeInfoLoaded: false })).toBe(false);
  });

  it('does not re-enroll a drive already on a managed node', () => {
    expect(shouldAutoEnroll({ ...base, currentServerManaged: true })).toBe(
      false,
    );
  });

  it('switches an enrolled drive that this device has not switched to', () => {
    expect(shouldAutoEnroll(base)).toBe(true);
  });

  it('leaves hosted drives to desktop routing even if the embedded node has a copy', () => {
    const desktop = {
      route: 'default',
      embedded: true,
      hasDriveRoot: true,
      resourceCount: 2,
    } as const;
    expect(shouldAutoEnroll({ ...base, desktop })).toBe(false);
    expect(
      shouldAutoEnroll({
        ...base,
        desktop: { ...desktop, route: 'checking' },
      }),
    ).toBe(false);
    expect(
      shouldAutoEnroll({
        ...base,
        desktop: { ...desktop, route: 'remote', embedded: false },
      }),
    ).toBe(false);
  });

  it('waits for a populated embedded source before uploading a newly paid drive', () => {
    const paid = { ...base, accountEnrolled: false, paidPlanActive: true };
    const desktop = {
      route: 'default',
      embedded: true,
      hasDriveRoot: true,
    } as const;
    expect(shouldAutoEnroll({ ...paid, desktop })).toBe(false);
    expect(
      shouldAutoEnroll({ ...paid, desktop: { ...desktop, resourceCount: 0 } }),
    ).toBe(false);
    expect(
      shouldAutoEnroll({
        ...paid,
        desktop: { ...desktop, resourceCount: 1, hasDriveRoot: false },
      }),
    ).toBe(false);
    expect(
      shouldAutoEnroll({
        ...paid,
        desktop: { ...desktop, resourceCount: 3, route: 'checking' },
      }),
    ).toBe(false);
    expect(
      shouldAutoEnroll({ ...paid, desktop: { ...desktop, resourceCount: 3 } }),
    ).toBe(true);
  });

  it('enrolls a paid drive that is not enrolled yet', () => {
    expect(
      shouldAutoEnroll({
        ...base,
        accountEnrolled: false,
        paidPlanActive: true,
      }),
    ).toBe(true);
    expect(shouldAutoEnroll({ ...base, accountEnrolled: false })).toBe(false);
    expect(shouldAutoEnroll({ ...base, accountEnrolled: null })).toBe(false);
  });
});

describe('a drive the provider node does not host', () => {
  const base = { managed: true, refusedByServer: false, cloudEnrolled: null };

  it('is one the node refuses, or the account does not enroll', () => {
    expect(driveUnhostedOnProvider({ ...base, refusedByServer: true })).toBe(
      true,
    );
    expect(driveUnhostedOnProvider({ ...base, cloudEnrolled: false })).toBe(
      true,
    );
  });

  it('is not guessed while the enrollment is unknown, nor for a hosted drive', () => {
    expect(driveUnhostedOnProvider(base)).toBe(false);
    expect(driveUnhostedOnProvider({ ...base, cloudEnrolled: true })).toBe(
      false,
    );
  });

  it('never applies to a self-hosted server', () => {
    expect(
      driveUnhostedOnProvider({
        managed: false,
        refusedByServer: true,
        cloudEnrolled: false,
      }),
    ).toBe(false);
  });
});
