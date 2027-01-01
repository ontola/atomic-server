import { describe, it, vi } from 'vitest';
import {
  core,
  commits,
  server,
  isAtomicIdentifier,
  isCommitSubject,
} from './index.js';
import { mockLocalPersistence, testStore } from './test-store.js';

/**
 * Unhosted drives (e.g. the demo workspace): resources save and
 * stamp lastCommit entirely client-side — nothing may ever be POSTed
 * or enrolled in the outbox.
 */
describe('Unhosted drives', () => {
  it('waits for a readable root before asking for the server inventory', async ({
    expect,
  }) => {
    const { store } = await testStore();
    const drive = 'atomic:uploading-drive';
    const ws = {
      readyState: WebSocket.OPEN,
      resyncDrive: vi.fn(async () => {}),
      fetch: vi
        .fn()
        .mockRejectedValueOnce(new Error('Root not found yet'))
        .mockResolvedValue({}),
      driveInventory: vi.fn(async () => [{ subject: drive, vv: { peer: 1 } }]),
    };
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue(ws as never);
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      flush: vi.fn(async () => {}),
      getResourceWithSnapshot: async () => ({
        jsonAd: '{}',
        snapshot: new Uint8Array([1]),
      }),
      getVersionVectorsForDrive: vi.fn(async () => ({ [drive]: { peer: 1 } })),
    } as never);
    vi.spyOn(store, 'subscribeWebSocket').mockImplementation(() => {});
    vi.useFakeTimers();

    try {
      const upload = store.syncDriveToServerAndVerify(drive);
      await vi.waitFor(() => expect(ws.fetch).toHaveBeenCalledTimes(1));
      expect(ws.driveInventory).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2000);
      await upload;
      expect(ws.driveInventory).toHaveBeenCalledExactlyOnceWith(drive, '');
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  /** Copies a drive to a server that has all of it but `lacks`. */
  async function copyWithout(lacks: (me: string) => string) {
    const { store, agentDID } = await testStore();
    const drive = 'atomic:uploading-drive';
    store.registerUnhostedDrive(drive);
    vi.spyOn(store, 'getDefaultWebSocket').mockReturnValue({
      readyState: WebSocket.OPEN,
      resyncDrive: async () => {},
      fetch: async () => ({}),
      subscribeToDrive: () => {},
      driveInventory: async () => [{ subject: drive, vv: { peer: 1 } }],
    } as never);
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      flush: async () => {},
      getResourcesWithSnapshots: async (ids: string[]) =>
        ids.map(() => ({ jsonAd: '{}', snapshot: new Uint8Array([1]) })),
      getVersionVectorsForDrive: async () => ({
        [drive]: { peer: 1 },
        [lacks(agentDID)]: { peer: 1 },
      }),
    } as never);

    // Shorter than the wait between two attempts: exactly one attempt, also
    // on a machine that is busy.
    const copied = await store
      .syncDriveToServerAndVerify(drive, 1_000)
      .then(() => 'copied')
      .catch(String);

    return { copied, unhosted: store.isUnhostedDrive(drive) };
  }

  it('does not wait for the profile of an agent that only it can send', async ({
    expect,
  }) => {
    const other = `atomic:agent:${'A'.repeat(43)}`;
    expect(await copyWithout(() => other)).toEqual({
      copied: 'copied',
      unhosted: false,
    });
  });

  it.for([
    ['an ordinary item', () => 'atomic:page'],
    ['a property', () => 'atomic:prop:column'],
    ['a public key that is no agent', () => 'https://a.test/agents/abc'],
    ["the person's own profile", (me: string) => me],
  ] as const)(
    'is not copied while the server lacks %s',
    async ([, lacks], { expect }) => {
      const { copied, unhosted } = await copyWithout(lacks);
      expect(copied).toContain('missing 1 item');
      expect(unhosted).toBe(true);
    },
  );

  it('saves the drive without POSTing or enrolling the outbox', async ({
    expect,
  }) => {
    const { store, posted } = await testStore();
    mockLocalPersistence(store);

    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Demo team' },
    });
    store.registerUnhostedDrive(drive.subject);

    const result = await drive.save();

    expect(result).toBe('persisted');
    expect(posted).toHaveLength(0);
    expect(store.outbox.size).toBe(0);
    expect(isAtomicIdentifier(drive.subject)).toBe(true);

    const lastCommit = String(drive.get(commits.properties.lastCommit));
    expect(isCommitSubject(lastCommit)).toBe(true);
    expect(store.resources.has(lastCommit)).toBe(false);
  });

  it('resolves children as unhosted and stamps lastCommit locally', async ({
    expect,
  }) => {
    const { store, posted } = await testStore();
    mockLocalPersistence(store);

    const drive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Demo team' },
    });
    store.registerUnhostedDrive(drive.subject);
    await drive.save();

    const doc = await store.newResource({
      parent: drive.subject,
      propVals: { [core.properties.name]: 'Welcome' },
    });

    expect(store.isUnhostedSubject(doc.subject)).toBe(true);

    await doc.save();
    const first = String(doc.get(commits.properties.lastCommit));
    expect(isCommitSubject(first)).toBe(true);

    await doc.set(core.properties.name, 'Welcome aboard');
    await doc.save();
    const second = String(doc.get(commits.properties.lastCommit));

    expect(second).not.toBe(first);

    expect(posted).toHaveLength(0);
    expect(store.outbox.size).toBe(0);
  });

  it('leaves other drives untouched', async ({ expect }) => {
    const { store, posted } = await testStore();
    mockLocalPersistence(store);

    const localDrive = await store.newResource({
      isA: server.classes.drive,
      noParent: true,
      propVals: { [core.properties.name]: 'Demo team' },
    });
    store.registerUnhostedDrive(localDrive.subject);
    await localDrive.save();

    // A resource outside the unhosted drive still drains normally.
    const synced = await store.newResource({
      propVals: { [core.properties.name]: 'Synced' },
    });

    expect(store.isUnhostedSubject(synced.subject)).toBe(false);

    await synced.save();

    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every(commit => commit.subject !== localDrive.subject)).toBe(
      true,
    );
  });
});
