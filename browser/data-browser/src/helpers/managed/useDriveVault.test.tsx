// @vitest-environment jsdom
// @wc-ignore-file
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useDriveVault } from './useDriveVault';
import { hasDriveTransfer } from '../driveTransfers';
import { getManagedEnrollments } from './enrollmentApi';
import { EMPTY_NODE_INFO, fetchManagedInfo } from '../managedServer';

const DRIVE = 'did:ad:drive';
const restoreOutcome = {
  packsRead: 1,
  objectsSkipped: 0,
  objectsUnreadable: 0,
  resourcesRestored: 3,
  tombstonesApplied: 0,
};

const store = {
  getAgent: () => ({ subject: 'did:ad:agent:x' }),
  getClientDb: () => null,
  normalizeSubject: (s: string) => s,
  registerUnhostedDrive: vi.fn(),
  reloadResource: vi.fn(async () => undefined),
  getServerUrl: () => 'https://node1.example',
};

vi.mock('@tomic/react', () => ({
  useStore: () => store,
  pageDatabaseOf: () => undefined,
}));
const vaultInputs = vi.hoisted(() => ({
  last: undefined as
    | { driveReadable?: (d: string) => Promise<boolean> }
    | undefined,
  tauri: false,
  hasData: vi.fn(async () => true),
  nodeHasDrive: vi.fn(async () => true),
}));

vi.mock('./useVaultBackup', () => ({
  useVaultBackup: (input: typeof vaultInputs.last) => {
    vaultInputs.last = input;

    return { restore: async () => restoreOutcome };
  },
}));
vi.mock('../tauri', () => ({ isRunningInTauri: () => vaultInputs.tauri }));
vi.mock('../driveData', async importOriginal => ({
  ...(await importOriginal<typeof import('../driveData')>()),
  deviceHasDriveData: vaultInputs.hasData,
  embeddedNodeHasDrive: vaultInputs.nodeHasDrive,
}));
vi.mock('./vaultKeyOps', () => ({
  loadVaultKeyOps: async () => {
    throw new Error('no wasm');
  },
}));
vi.mock('./enrollmentApi', () => ({ getManagedEnrollments: vi.fn() }));
vi.mock('../managedServer', async importOriginal => ({
  ...(await importOriginal<typeof import('../managedServer')>()),
  fetchManagedInfo: vi.fn(),
}));
// A node-backed origin, like the managed node1 in the bug report.
vi.mock('../originNode', () => ({ isOriginWithoutNode: () => false }));

/**
 * The "Restore from Cloud Vault" button. Restoring a drive no Cloud Server
 * hosts used to leave it unregistered, so the connected managed node refused
 * every write ("not enrolled for sync on this node").
 */
describe('useDriveVault restore', () => {
  beforeEach(() => {
    store.registerUnhostedDrive.mockClear();
    vi.mocked(fetchManagedInfo).mockResolvedValue({
      ...EMPTY_NODE_INFO,
      managed: true,
    });
  });

  const restore = async () => {
    const { result } = renderHook(() => useDriveVault(DRIVE));

    await result.current.restore();
  };

  it('keeps a restored drive that nothing hosts on this device', async () => {
    vi.mocked(getManagedEnrollments).mockResolvedValue([]);
    await restore();
    expect(store.registerUnhostedDrive).toHaveBeenCalledWith(DRIVE);
  });

  it('counts the drive as being fetched until it is reopened', async () => {
    const { result } = renderHook(() => useDriveVault(DRIVE));
    const running = result.current.restore();
    const agent = store.getAgent().subject;
    expect(hasDriveTransfer(agent, DRIVE)).toBe(true);
    await running;
    expect(hasDriveTransfer(agent, DRIVE)).toBe(false);
  });

  it('leaves a hosted drive on its node', async () => {
    vi.mocked(getManagedEnrollments).mockResolvedValue([
      { drive_subject: DRIVE, agent_subject: null, status: 'Active' },
    ]);
    await restore();
    expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  });

  // Enrollments list Cloud Server hosting only: a drive on a self-hosted
  // AtomicServer has none, and must keep saving to its server.
  it('leaves a drive on a self-hosted server alone', async () => {
    vi.mocked(fetchManagedInfo).mockResolvedValue(EMPTY_NODE_INFO);
    vi.mocked(getManagedEnrollments).mockResolvedValue([]);
    await restore();
    expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  });

  it('does not treat a failed lookup as "not hosted"', async () => {
    vi.mocked(getManagedEnrollments).mockRejectedValue(new Error('offline'));
    await restore();
    expect(store.registerUnhostedDrive).not.toHaveBeenCalled();
  });
});

/**
 * The desktop and Android apps keep the drive in the node, whose db has no
 * resource reader, so the restore's "is the drive in the backup" check asks
 * the node itself. Not the store's server: that can be a cloud node, which
 * answered "not found" for a drive the restore had just written into this
 * device's node. The browser keeps its db reader.
 */
describe('useDriveVault restored-drive check', () => {
  beforeEach(() => {
    vaultInputs.hasData.mockClear();
    vaultInputs.nodeHasDrive.mockClear();
  });

  it('gives the Tauri apps a check that asks the embedded node', async () => {
    vaultInputs.tauri = true;
    renderHook(() => useDriveVault(DRIVE));

    const check = vaultInputs.last?.driveReadable;

    expect(check).toBeTypeOf('function');
    vaultInputs.nodeHasDrive.mockResolvedValueOnce(false);
    await expect(check!(DRIVE)).resolves.toBe(false);
    expect(vaultInputs.nodeHasDrive).toHaveBeenCalledWith(store, DRIVE);
    expect(vaultInputs.hasData).not.toHaveBeenCalled();
  });

  it('gives the browser none', () => {
    vaultInputs.tauri = false;
    renderHook(() => useDriveVault(DRIVE));
    expect(vaultInputs.last?.driveReadable).toBeUndefined();
  });
});
