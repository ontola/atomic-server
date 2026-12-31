import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import toast from 'react-hot-toast';
import {
  Agent,
  AtomicError,
  DATABASE_HELD_ERROR_NAME,
  ErrorType,
  JSCryptoProvider,
  Store,
  Resource,
  core,
  dataBrowser,
  server,
} from '@tomic/lib';
import {
  backUpOwnDrives,
  isBackedUpInVault,
  isEmbeddedVaultDrive,
  ensureVaultBackup,
  onVaultFull,
  forgetEnrolledVaults,
  isFetchingVaultFiles,
  onVaultChanged,
  setVaultOptOut,
  restoreFromVault,
  restoreListedDrives,
  watchForVaultBackups,
  type VaultAutoBackupDeps,
} from './vaultAutoBackup';
import { setDatabaseBlocked } from '../databaseBlocked';
import { getDriveTransfers, type DriveTransfers } from '../driveTransfers';
import { getManagedEnrollments } from './enrollmentApi';
import { noteManagedSessionChanged } from './session';
import { EMPTY_NODE_INFO, fetchManagedInfo } from '../managedServer';
import {
  VaultObjectTooLargeError,
  VaultSessionEndedError,
  VaultTimeoutError,
  type BlobRestoreOutcome,
  forgetVaultBackupProblems,
  getVaultBackupProblem,
  type VaultEnrollment,
  type VaultKeyOps,
} from './vault';

/**
 * Cloud Vault is on for everyone, without a button. These cover the three
 * decisions that make that safe: it never blocks or throws, it never enrols a
 * drive its owner switched off, and it restores only when there is actually
 * something to restore.
 */

vi.mock('./enrollmentApi', () => ({ getManagedEnrollments: vi.fn() }));
vi.mock('../privateDrive', () => ({
  fetchPrivateDriveSubject: vi.fn(async () => 'did:ad:home'),
}));
vi.mock('../managedServer', async importOriginal => ({
  ...(await importOriginal<typeof import('../managedServer')>()),
  fetchManagedInfo: vi.fn(),
}));

const DRIVE = 'did:ad:drive:test';
const PSEUDONYM = 'pseudonym-1';
const LANE = 'ab'.repeat(32);
const KEY = new Uint8Array(32).fill(9);

const keys: VaultKeyOps & { proofMessage: Uint8Array } = {
  proofMessage: new Uint8Array([1, 2, 3]),
  vaultGenerateKey: () => KEY,
  vaultWrapKey: () => 'envelope',
  vaultUnwrapKey: () => KEY,
};

const enrollment: VaultEnrollment = {
  id: '1',
  drive_subject: DRIVE,
  drive_pseudonym: PSEUDONYM,
  status: 'active',
  used_bytes: 0,
  quota_bytes: 100,
  last_backup_at: null,
};

async function signedInStore(): Promise<Store> {
  const store = new Store({ serverUrl: 'https://example.com', connect: false });
  const pair = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(pair.privateKey),
      `did:ad:agent:${pair.publicKey}`,
    ),
  );

  return store;
}

function fakeDeps(overrides: Partial<VaultAutoBackupDeps> = {}) {
  const deps: VaultAutoBackupDeps = {
    hasAccount: vi.fn(async () => true),
    loadKeys: vi.fn(async () => keys),
    db: vi.fn(async () => ({}) as never),
    setUpVaultForDrive: vi.fn(async () => ({
      enrollment,
      driveKey: KEY,
      keyEpoch: 1,
    })),
    runVaultBackup: vi.fn(async () => ({
      status: 'backed-up' as const,
      kind: 'pack' as const,
      resources: 1,
      unchanged: 0,
      bytes: 10,
      objectKey: 'k',
    })),
    listVaultDrives: vi.fn(async () => [enrollment]),
    getVaultState: vi.fn(async () => ({
      enrollment,
      lanes: {},
      checkpoints: [],
      pending_uploads: 0,
      confirmed_objects: 1,
    })),
    recoverDriveKey: vi.fn(async () => ({ driveKey: KEY, keyEpoch: 1 })),
    restoreDrive: vi.fn(async () => ({
      packsRead: 1,
      objectsSkipped: 0,
      objectsUnreadable: 0,
      resourcesRestored: 3,
      tombstonesApplied: 0,
    })),
    optedOut: vi.fn(() => false),
    ...overrides,
  };

  return deps;
}

beforeEach(() => {
  forgetEnrolledVaults();
  forgetVaultBackupProblems();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  // A test that stubs `window` and then throws before its own cleanup used to
  // leave the stub in place for the whole file. `new Store()` reads
  // `localStorage` whenever a `window` exists, so eleven later tests died on
  // `localStorage is not defined` with nothing wrong in them.
  vi.unstubAllGlobals();
});

describe('ensureVaultBackup', () => {
  it('shares display metadata when the drive is only in local storage', async () => {
    const store = await signedInStore();
    vi.spyOn(store, 'getClientDb').mockReturnValue({
      getResource: vi.fn(async () =>
        JSON.stringify({
          [core.properties.name]: 'Personal notes',
          [dataBrowser.properties.emoji]: '📒',
        }),
      ),
    } as unknown as ReturnType<Store['getClientDb']>);
    const deps = fakeDeps();
    await ensureVaultBackup(store, DRIVE, deps);
    expect(deps.setUpVaultForDrive).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { name: 'Personal notes', emoji: '📒' },
      }),
    );
  });

  it('shares the drive name and emoji and refreshes them after edits', async () => {
    const store = await signedInStore();
    const drive = new Resource(DRIVE);
    await drive.set(core.properties.name, 'Design', false);
    await drive.set(dataBrowser.properties.emoji, '🎨', false);
    store.addResource(drive);
    const deps = fakeDeps();
    await ensureVaultBackup(store, DRIVE, deps);
    expect(deps.setUpVaultForDrive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: { name: 'Design', emoji: '🎨' },
      }),
    );
    await drive.set(core.properties.name, 'Studio', false);
    await ensureVaultBackup(store, DRIVE, deps);
    expect(deps.setUpVaultForDrive).toHaveBeenLastCalledWith(
      expect.objectContaining({
        metadata: { name: 'Studio', emoji: '🎨' },
      }),
    );
  });

  it('enrols and backs up a signed-in drive', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('backed-up');
    expect(deps.setUpVaultForDrive).toHaveBeenCalledWith(
      expect.objectContaining({
        driveSubject: DRIVE,
        agentSubject: store.getAgent()!.subject,
      }),
    );
    expect(deps.runVaultBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        driveSubject: DRIVE,
        drivePseudonym: PSEUDONYM,
        driveKey: KEY,
      }),
    );
  });

  /** The second pass must not enrol again: the key is already in hand. */
  it('does not enroll a drive while the local identity disagrees with the portal account', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ identityMatches: vi.fn(async () => false) });
    expect(await ensureVaultBackup(store, DRIVE, deps)).toEqual({
      status: 'skipped',
      reason: 'account identity needs reconciliation',
    });
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
  });

  it('stays quiet when another tab signs in as a different account mid-pass', async () => {
    const store = await signedInStore();
    const identityMatches = vi.fn(async () => true);
    const deps = fakeDeps({
      identityMatches,
      runVaultBackup: vi.fn(async () => {
        // The other tab's sign-in lands while this pass is in flight.
        identityMatches.mockResolvedValue(false);
        throw new Error('Cloud Vault enrollment not found');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await ensureVaultBackup(store, DRIVE, deps)).toEqual({
      status: 'skipped',
      reason: 'backup cancelled by account change',
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stays quiet when another tab signs in as a different account mid-pull', async () => {
    const store = await signedInStore();
    const identityMatches = vi.fn(async () => true);
    const deps = fakeDeps({
      identityMatches,
      pullDrive: vi.fn(async () => {
        identityMatches.mockResolvedValue(false);
        throw new Error('Cloud Vault enrollment not found');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await ensureVaultBackup(store, DRIVE, deps)).toEqual({
      status: 'skipped',
      reason: 'backup cancelled by account change',
    });
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /**
   * The other tab's account is still onboarding: no recovery secret and no
   * enrollment yet, so the identity check finds nothing to disagree with.
   * The session's account is what changed.
   */
  it('stays quiet when the other account is too new for the identity check', async () => {
    const store = await signedInStore();
    const accountEmail = vi.fn(async () => 'first@example.com');
    const deps = fakeDeps({
      identityMatches: vi.fn(async () => true),
      accountEmail,
      runVaultBackup: vi.fn(async () => {
        accountEmail.mockResolvedValue('second@example.com');
        throw new Error('Cloud Vault enrollment not found');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await ensureVaultBackup(store, DRIVE, deps)).toEqual({
      status: 'skipped',
      reason: 'backup cancelled by account change',
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('still reports a failure while the account is unchanged', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      identityMatches: vi.fn(async () => true),
      runVaultBackup: vi.fn(async () => {
        throw new Error('Cloud Vault enrollment not found');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await ensureVaultBackup(store, DRIVE, deps)).status).toBe('failed');
    expect(warn).toHaveBeenCalledWith(
      '[cloud-vault] backup failed',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('shows a quota-exceeded failure once, not on every retry', async () => {
    const store = await signedInStore();
    const notify = vi.spyOn(store, 'notifyError').mockImplementation(() => {});
    const full = vi.fn();
    const off = onVaultFull(full);
    const deps = fakeDeps({
      identityMatches: vi.fn(async () => true),
      runVaultBackup: vi.fn(async () => {
        throw new Error('Cloud Vault quota exceeded');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await ensureVaultBackup(store, DRIVE, deps);
    await ensureVaultBackup(store, DRIVE, deps);
    expect(full).toHaveBeenCalledTimes(1);
    expect(full).toHaveBeenCalledWith(DRIVE, 'full');
    // A full vault is not an error report.
    expect(notify).not.toHaveBeenCalled();
    off();
    warn.mockRestore();
  });

  /**
   * A drive whose sealed history is over the per-object limit never gets its
   * first backup. The pass has to say so as its own outcome: not "failed"
   * (which is retried) and never "backed up".
   */
  it('reports a backup too large to store as its own outcome, once', async () => {
    const store = await signedInStore();
    const notify = vi.spyOn(store, 'notifyError').mockImplementation(() => {});
    const blocked = vi.fn();
    const off = onVaultFull(blocked);
    const changed = vi.fn();
    const offChanged = onVaultChanged(changed);
    const tooLarge = new VaultObjectTooLargeError(
      'checkpoint',
      80 * 1024 ** 2,
      64 * 1024 ** 2,
    );
    const deps = fakeDeps({
      identityMatches: vi.fn(async () => true),
      runVaultBackup: vi.fn(async () => {
        throw tooLarge;
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const outcome = await ensureVaultBackup(store, DRIVE, deps);
    await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome).toEqual({ status: 'too-large', error: tooLarge });
    expect(isBackedUpInVault(DRIVE)).toBe(false);
    expect(blocked).toHaveBeenCalledTimes(1);
    expect(blocked).toHaveBeenCalledWith(DRIVE, 'too-large');
    // Screens showing this drive's backup re-read on every such pass.
    expect(changed).toHaveBeenCalledWith(DRIVE);
    expect(notify).not.toHaveBeenCalled();
    off();
    offChanged();
    warn.mockRestore();
  });

  it('announces a full vault again after a backup succeeds', async () => {
    const store = await signedInStore();
    const full = vi.fn();
    const off = onVaultFull(full);
    const runVaultBackup = vi.fn(async () => {
      throw new Error('Cloud Vault quota exceeded');
    });
    const deps = fakeDeps({
      identityMatches: vi.fn(async () => true),
      runVaultBackup,
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await ensureVaultBackup(store, DRIVE, deps);
    runVaultBackup.mockResolvedValueOnce(
      (await fakeDeps().runVaultBackup({} as never)) as never,
    );
    await ensureVaultBackup(store, DRIVE, deps);
    await ensureVaultBackup(store, DRIVE, deps);
    expect(full).toHaveBeenCalledTimes(2);
    off();
    warn.mockRestore();
  });

  it('reuses the enrollment on later passes', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();

    await ensureVaultBackup(store, DRIVE, deps);
    await ensureVaultBackup(store, DRIVE, deps);

    expect(deps.setUpVaultForDrive).toHaveBeenCalledTimes(1);
    expect(deps.hasAccount).toHaveBeenCalledTimes(2);
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(2);
  });

  it('respects an account-side opt-out before automatic enrollment', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ canEnroll: vi.fn(async () => false) });
    expect(await ensureVaultBackup(store, DRIVE, deps)).toMatchObject({
      status: 'skipped',
      reason: 'automatic backup is not allowed for this drive',
    });
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
  });

  it('does not reuse an enrollment after the account session ends', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();
    await ensureVaultBackup(store, DRIVE, deps);
    vi.mocked(deps.hasAccount).mockResolvedValue(false);
    expect(await ensureVaultBackup(store, DRIVE, deps)).toMatchObject({
      status: 'skipped',
    });
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
  });

  it('cancels before upload if the account signed out during encryption', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();
    vi.mocked(deps.runVaultBackup).mockImplementation(async args => {
      vi.mocked(deps.hasAccount).mockResolvedValue(false);
      await args.beforeNetworkWrite!();
      throw new Error('Must not upload after sign-out');
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const outcome = await ensureVaultBackup(store, DRIVE, deps);
    expect(outcome.status).toBe('skipped');
    expect(warning).not.toHaveBeenCalled();
    warning.mockRestore();
  });

  it('quietly skips a backup when its request loses the account session', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      runVaultBackup: vi.fn(async () => {
        throw new VaultSessionEndedError();
      }),
    });
    expect(await ensureVaultBackup(store, DRIVE, deps)).toMatchObject({
      status: 'skipped',
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('cancels an in-flight backup when the agent changes', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      runVaultBackup: vi.fn(async args => {
        store.setAgent(undefined);
        expect(args.signal?.aborted).toBe(true);
        throw new Error('ClientDb worker destroyed');
      }),
    });
    expect(await ensureVaultBackup(store, DRIVE, deps)).toMatchObject({
      status: 'skipped',
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('shares one pass between concurrent callers', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();

    await Promise.all([
      ensureVaultBackup(store, DRIVE, deps),
      ensureVaultBackup(store, DRIVE, deps),
    ]);

    expect(deps.setUpVaultForDrive).toHaveBeenCalledTimes(1);
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
  });

  it('does nothing without an account session', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ hasAccount: vi.fn(async () => false) });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome).toEqual({
      status: 'skipped',
      reason: 'no account session',
    });
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
  });

  it('does nothing when signed out', async () => {
    const store = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    const deps = fakeDeps();

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('skipped');
    expect(deps.hasAccount).not.toHaveBeenCalled();
  });

  /**
   * "On by default" must not mean "cannot be turned off": the Sync page's
   * "Turn off" would otherwise be undone by the next sign-in.
   */
  it('respects a drive its owner switched off', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ optedOut: vi.fn(() => true) });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('skipped');
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
  });

  it('reports failure instead of throwing, and retries enrollment next time', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      runVaultBackup: vi
        .fn()
        .mockRejectedValueOnce(new Error('storage down'))
        .mockResolvedValueOnce({ status: 'nothing-to-do' }),
    });

    const first = await ensureVaultBackup(store, DRIVE, deps);
    expect(first.status).toBe('failed');

    const second = await ensureVaultBackup(store, DRIVE, deps);
    expect(second.status).toBe('nothing-to-do');
    expect(deps.setUpVaultForDrive).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'enrolling',
      (): Partial<VaultAutoBackupDeps> => ({
        setUpVaultForDrive: vi.fn().mockRejectedValue(new Error('down')),
      }),
    ],
    [
      'the upload',
      (): Partial<VaultAutoBackupDeps> => ({
        runVaultBackup: vi.fn().mockRejectedValue(new Error('down')),
      }),
    ],
  ])(
    'tells the screens that show the backup when %s failed',
    async (_, broken) => {
      const store = await signedInStore();
      const heard: string[] = [];
      const off = onVaultChanged(drive => heard.push(drive));

      await ensureVaultBackup(store, DRIVE, fakeDeps(broken()));

      expect(getVaultBackupProblem(DRIVE)).toEqual({ kind: 'failed' });
      expect(heard).toEqual([DRIVE]);

      // Switching it off ends the matter.
      setVaultOptOut(DRIVE, true, store.getAgent()?.subject);
      expect(getVaultBackupProblem(DRIVE)).toBeUndefined();
      setVaultOptOut(DRIVE, false, store.getAgent()?.subject);
      off();
    },
  );

  it('says nothing about a pass that was skipped', async () => {
    const store = await signedInStore();
    await ensureVaultBackup(
      store,
      DRIVE,
      fakeDeps({
        runVaultBackup: vi.fn().mockRejectedValue(new VaultSessionEndedError()),
      }),
    );

    expect(getVaultBackupProblem(DRIVE)).toBeUndefined();
  });

  it('waits for the local database rather than skipping', async () => {
    const store = await signedInStore();
    let attach!: () => void;
    const deps = fakeDeps({
      db: vi.fn(
        () =>
          new Promise<never>(resolve => {
            attach = () => resolve({} as never);
          }),
      ),
    });

    const pass = ensureVaultBackup(store, DRIVE, deps);
    await Promise.resolve();
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();

    attach();
    expect((await pass).status).toBe('backed-up');
  });

  it('skips when this build has no local database', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ db: vi.fn(async () => null) });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome).toEqual({
      status: 'skipped',
      reason: 'no local database',
    });
    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
  });

  it('tells vault-status listeners which drive changed', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();
    const changed: string[] = [];
    const off = onVaultChanged(drive => changed.push(drive));

    await ensureVaultBackup(store, DRIVE, deps);
    expect(changed).toEqual([DRIVE]);

    off();
    forgetEnrolledVaults();
    await ensureVaultBackup(store, DRIVE, deps);
    expect(changed).toEqual([DRIVE]);
  });
});

/**
 * Cloud Vault as a way to sync: before a device backs up, it fetches what the
 * other devices backed up, and the copies this tab has open are merged.
 */
describe('pulling before a backup', () => {
  const pulled = (overrides = {}) => ({
    status: 'pulled' as const,
    objects: 1,
    changedSubjects: ['did:ad:note', 'did:ad:remade'],
    removedSubjects: ['did:ad:gone'],
    replacedSubjects: ['did:ad:remade'],
    ...overrides,
  });

  it('holds one lock for the pull and the backup, and gives the backup the state the pull read', async () => {
    const store = await signedInStore();
    vi.spyOn(store, 'mergeFromLocalDatabase').mockResolvedValue(undefined);
    const state = {
      enrollment,
      lanes: { [LANE]: 4 },
      checkpoints: [],
      pending_uploads: 0,
      confirmed_objects: 4,
    };
    const hold = { drivePseudonym: PSEUDONYM, held: true };
    const deps = fakeDeps({
      pullDrive: vi.fn(async () =>
        pulled({
          status: 'up-to-date',
          objects: 0,
          changedSubjects: [],
          removedSubjects: [],
          state,
        }),
      ),
      withVaultLock: vi.fn(async (_pseudonym, _signal, work) => work(hold)),
    });

    await ensureVaultBackup(store, DRIVE, deps, { pull: true });

    expect(deps.withVaultLock).toHaveBeenCalledTimes(1);
    expect(deps.withVaultLock).toHaveBeenCalledWith(
      PSEUDONYM,
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(deps.pullDrive).toHaveBeenCalledWith(
      expect.objectContaining({ lock: hold }),
    );
    // One `GET /state` per pass: the backup is handed the pull's.
    expect(deps.runVaultBackup).toHaveBeenCalledWith(
      expect.objectContaining({ lock: hold, state }),
    );
    expect(deps.getVaultState).not.toHaveBeenCalled();
  });

  it('does not hand over a state when the pull failed, and takes no lock for a pass that does not pull', async () => {
    const store = await signedInStore();
    const hold = { drivePseudonym: PSEUDONYM, held: true };
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => {
        throw new Error('listing failed');
      }),
      withVaultLock: vi.fn(async (_pseudonym, _signal, work) => work(hold)),
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await ensureVaultBackup(store, DRIVE, deps, { pull: true });
    expect(deps.runVaultBackup).toHaveBeenLastCalledWith(
      expect.objectContaining({ lock: hold, state: undefined }),
    );

    await ensureVaultBackup(store, DRIVE, deps, { pull: false });
    expect(deps.withVaultLock).toHaveBeenCalledTimes(1);
    expect(deps.runVaultBackup).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ lock: expect.anything() }),
    );
  });

  it('reports a pull that timed out as a failed pass, and does not back up behind it', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => {
        throw new VaultTimeoutError();
      }),
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const outcome = await ensureVaultBackup(store, DRIVE, deps, { pull: true });

    expect(outcome.status).toBe('failed');
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(isBackedUpInVault(DRIVE)).toBe(false);
  });

  it('pulls first, merges what the pull imported, then backs up', async () => {
    const store = await signedInStore();
    const merge = vi
      .spyOn(store, 'mergeFromLocalDatabase')
      .mockResolvedValue(undefined);
    const deps = fakeDeps({ pullDrive: vi.fn(async () => pulled()) });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('backed-up');
    expect(deps.pullDrive).toHaveBeenCalledWith(
      expect.objectContaining({
        driveSubject: DRIVE,
        drivePseudonym: PSEUDONYM,
        driveKey: KEY,
        driveKeyEpoch: 1,
      }),
    );
    expect(merge).toHaveBeenCalledWith(
      ['did:ad:note', 'did:ad:remade'],
      ['did:ad:gone'],
      ['did:ad:remade'],
    );
    const order = (fn: unknown) =>
      vi.mocked(fn as () => void).mock.invocationCallOrder[0];
    expect(order(deps.pullDrive)).toBeLessThan(order(merge));
    expect(order(merge)).toBeLessThan(order(deps.runVaultBackup));
  });

  it('leaves the open copies alone when the pull imported nothing', async () => {
    const store = await signedInStore();
    const merge = vi.spyOn(store, 'mergeFromLocalDatabase');
    const deps = fakeDeps({
      pullDrive: vi.fn(async () =>
        pulled({
          status: 'up-to-date',
          objects: 0,
          changedSubjects: [],
          removedSubjects: [],
          replacedSubjects: [],
        }),
      ),
    });

    await ensureVaultBackup(store, DRIVE, deps);

    expect(merge).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
  });

  it('still backs up when the pull fails, and says the pull failed', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => {
        throw new Error('Vault download failed');
      }),
    });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('backed-up');
    expect(console.warn).toHaveBeenCalledWith(
      '[cloud-vault] pull failed',
      expect.any(Error),
    );
  });

  it('says so when a pull could not apply everything', async () => {
    const store = await signedInStore();
    vi.spyOn(store, 'mergeFromLocalDatabase').mockResolvedValue(undefined);
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => pulled({ status: 'partial' })),
    });

    await ensureVaultBackup(store, DRIVE, deps);

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not fully apply'),
    );
  });

  it('does not back up when the account ended during the pull', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => {
        throw new VaultSessionEndedError();
      }),
    });

    const outcome = await ensureVaultBackup(store, DRIVE, deps);

    expect(outcome.status).toBe('skipped');
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
  });

  it('never pulls without an account session', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      hasAccount: vi.fn(async () => false),
      pullDrive: vi.fn(async () => pulled()),
    });

    await ensureVaultBackup(store, DRIVE, deps);

    expect(deps.pullDrive).not.toHaveBeenCalled();
  });

  it('pulls at start, online, on becoming visible and on the periodic pass, not after an edit', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps({
      pullDrive: vi.fn(async () =>
        pulled({ changedSubjects: [], removedSubjects: [] }),
      ),
    });
    const listeners = new Map<string, () => void>();
    const doc = {
      visibilityState: 'visible',
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(`document:${name}`, fn),
      removeEventListener: () => undefined,
    };
    const win = {
      document: doc,
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(name, fn),
      removeEventListener: () => undefined,
    } as unknown as Window;
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      retryMs: 10_000,
      visiblePullMs: 1_000,
      window: win,
    });
    const passes = () => [
      vi.mocked(deps.pullDrive!).mock.calls.length,
      vi.mocked(deps.runVaultBackup).mock.calls.length,
    ];

    // The first pass after the app opens.
    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([1, 1]);

    // An edit goes up without asking the vault what others wrote.
    const edited = new Resource('atomic:edited');
    await edited.set('https://atomicdata.dev/properties/drive', DRIVE, false);
    store.notifyResourceSaved(edited);
    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([1, 2]);

    listeners.get('online')?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([2, 3]);

    // Long enough after the last pull; see the throttle test below.
    await vi.advanceTimersByTimeAsync(1_000);
    listeners.get('document:visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([3, 4]);

    // Going to the background backs up; it does not pull.
    doc.visibilityState = 'hidden';
    store.notifyResourceSaved(edited);
    listeners.get('document:visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(5);
    expect(passes()).toEqual([3, 5]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(passes()).toEqual([4, 6]);
    stop();
  });

  it('does not pull each time the tab becomes visible, only once the last pull is old enough', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps({
      pullDrive: vi.fn(async () =>
        pulled({ changedSubjects: [], removedSubjects: [] }),
      ),
    });
    const listeners = new Map<string, () => void>();
    const win = {
      document: {
        visibilityState: 'visible',
        addEventListener: (name: string, fn: () => void) =>
          listeners.set(`document:${name}`, fn),
        removeEventListener: () => undefined,
      },
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(name, fn),
      removeEventListener: () => undefined,
    } as unknown as Window;
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      retryMs: 600_000,
      visiblePullMs: 60_000,
      window: win,
    });
    const passes = () => [
      vi.mocked(deps.pullDrive!).mock.calls.length,
      vi.mocked(deps.runVaultBackup).mock.calls.length,
    ];

    const becomeVisible = async () => {
      listeners.get('document:visibilitychange')?.();
      await vi.advanceTimersByTimeAsync(20);
    };

    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([1, 1]);

    // Switching back and forth: each return backs up, none pulls again.
    await becomeVisible();
    await vi.advanceTimersByTimeAsync(30_000);
    await becomeVisible();
    expect(passes()).toEqual([1, 3]);

    // A minute after the last pull, a return pulls.
    await vi.advanceTimersByTimeAsync(30_000);
    await becomeVisible();
    expect(passes()).toEqual([2, 4]);

    // Coming back online always pulls, however recent the last one.
    listeners.get('online')?.();
    await vi.advanceTimersByTimeAsync(20);
    expect(passes()).toEqual([3, 5]);
    stop();
  });

  it('pulls on the retry when the pass that should have pulled did not run', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps({
      pullDrive: vi.fn(async () =>
        pulled({ changedSubjects: [], removedSubjects: [] }),
      ),
      // Enrolling fails once (offline), so the first pass never reaches the pull.
      setUpVaultForDrive: vi
        .fn()
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValue({ enrollment, driveKey: KEY, keyEpoch: 1 }),
    });
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      retryMs: 60_000,
      window: null,
    });

    await vi.advanceTimersByTimeAsync(20);
    expect(deps.pullDrive).not.toHaveBeenCalled();

    // The next pass is started by an edit, and still pulls.
    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    await vi.advanceTimersByTimeAsync(20);
    expect(deps.pullDrive).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('fetching missing files in the app on its own node', () => {
  const found = { restored: 0, present: 1, missing: 0, unreadable: 0 };
  const nothing = {
    status: 'up-to-date' as const,
    objects: 0,
    changedSubjects: [],
    removedSubjects: [],
    replacedSubjects: [],
  };
  const changes = {
    ...nothing,
    status: 'pulled' as const,
    objects: 1,
    changedSubjects: ['did:ad:photo'],
  };

  async function appWith(
    restoreFiles: VaultAutoBackupDeps['restoreFiles'],
    nodeHasDrive = true,
  ) {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = await signedInStore();
    vi.spyOn(store, 'mergeFromLocalDatabase').mockResolvedValue(undefined);
    const deps = fakeDeps({
      pullDrive: vi.fn(async () => nothing),
      restoreFiles,
      nodeHasDrive: vi.fn(async () => nodeHasDrive),
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    return {
      deps,
      pass: async () => {
        const outcome = await ensureVaultBackup(store, DRIVE, deps, {
          pull: true,
        });
        // The search is not awaited by the pass; let its result land.
        await new Promise(resolve => setTimeout(resolve));

        return outcome;
      },
    };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('looks once per session, and again after a pull that brought changes', async () => {
    const restoreFiles = vi.fn(async () => found);
    const { deps, pass } = await appWith(restoreFiles);

    await pass();
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(1);
    expect(restoreFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        driveSubject: DRIVE,
        drivePseudonym: PSEUDONYM,
        driveKey: KEY,
        keyEpoch: 1,
      }),
    );

    vi.mocked(deps.pullDrive!).mockResolvedValueOnce(changes);
    await pass();
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(2);
  });

  it('looks again after a while when a file was not in the backup yet', async () => {
    const restoreFiles = vi
      .fn()
      .mockResolvedValueOnce({ ...found, missing: 1 })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ...found, unreadable: 1 });
    const { pass } = await appWith(restoreFiles);

    await pass();
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 10 * 60_000);
    await pass();
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 10 * 60_000);
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(3);

    // A file that cannot be read is not downloaded over and over.
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(3);
  });

  it('does not hold up a backup, and a change during a search starts another', async () => {
    let finish!: (result: typeof found) => void;
    const restoreFiles = vi
      .fn()
      .mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
      .mockResolvedValue(found);
    const { deps, pass } = await appWith(restoreFiles);

    expect((await pass()).status).toBe('backed-up');
    vi.mocked(deps.pullDrive!).mockResolvedValueOnce(changes);
    expect((await pass()).status).toBe('backed-up');
    expect(restoreFiles).toHaveBeenCalledTimes(1);

    finish(found);
    await pass();
    await pass();
    expect(restoreFiles).toHaveBeenCalledTimes(2);
  });

  it('does not copy a drive to the computer that its node does not hold', async () => {
    const restoreFiles = vi.fn(async () => found);
    const { deps, pass } = await appWith(restoreFiles, false);

    expect((await pass()).status).toBe('skipped');
    expect(deps.pullDrive).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(restoreFiles).not.toHaveBeenCalled();
  });

  it('leaves a browser alone', async () => {
    const restoreFiles = vi.fn(async () => found);
    const { deps, pass } = await appWith(restoreFiles);
    vi.unstubAllGlobals();
    vi.mocked(deps.pullDrive!).mockResolvedValue(changes);

    await pass();
    expect(restoreFiles).not.toHaveBeenCalled();
  });
});

describe('restoreFromVault', () => {
  it.each(['active', 'suspended'])(
    'restores a %s legacy enrollment even when its canonical alias is empty',
    async status => {
      const store = await signedInStore();
      const canonicalDrive = DRIVE.replace('did:ad:', 'atomic:');
      const deps = fakeDeps({
        listVaultDrives: vi.fn(async () => [
          {
            ...enrollment,
            drive_subject: canonicalDrive,
            drive_pseudonym: 'empty',
          },
          { ...enrollment, status, last_backup_at: 1 },
        ]),
      });

      expect((await restoreFromVault(store, canonicalDrive, deps)).status).toBe(
        'restored',
      );
      expect(deps.getVaultState).toHaveBeenCalledExactlyOnceWith(PSEUDONYM);
    },
  );

  it('restores a drive with a confirmed backup using its current key epoch', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      recoverDriveKey: vi.fn(async () => ({ driveKey: KEY, keyEpoch: 3 })),
    });

    const outcome = await restoreFromVault(store, DRIVE, deps);

    expect(outcome.status).toBe('restored');
    expect(deps.recoverDriveKey).toHaveBeenCalledWith(
      expect.objectContaining({ drivePseudonym: PSEUDONYM }),
    );
    expect(deps.restoreDrive).toHaveBeenCalledWith(
      expect.objectContaining({
        drivePseudonym: PSEUDONYM,
        driveKey: KEY,
        keyEpoch: 3,
      }),
    );
  });

  it('reports the download, and again while the files come in', async () => {
    const store = await signedInStore();
    const progress = vi.fn();
    const deps = fakeDeps({
      restoreDrive: vi.fn(async args => {
        args.onProgress?.(1, 2);
        args.onProgress?.(2, 2);
        await args.beforeImport?.();

        return {
          packsRead: 1,
          objectsSkipped: 0,
          objectsUnreadable: 0,
          resourcesRestored: 2,
          tombstonesApplied: 0,
        };
      }),
    });

    await restoreFromVault(store, DRIVE, deps, progress);

    expect(progress.mock.calls).toEqual([[0.5], [1], [1]]);
  });

  it('merges what a restore imported into the copies the tab holds', async () => {
    const store = await signedInStore();
    const merge = vi
      .spyOn(store, 'mergeFromLocalDatabase')
      .mockResolvedValue(undefined);
    const deps = fakeDeps({
      restoreDrive: vi.fn(async () => ({
        packsRead: 1,
        objectsSkipped: 0,
        objectsUnreadable: 0,
        resourcesRestored: 2,
        tombstonesApplied: 1,
        changedSubjects: ['did:ad:note', 'did:ad:remade'],
        removedSubjects: ['did:ad:gone'],
        replacedSubjects: ['did:ad:remade'],
      })),
    });

    const outcome = await restoreFromVault(store, DRIVE, deps);

    expect(outcome.status).toBe('restored');
    expect(merge).toHaveBeenCalledExactlyOnceWith(
      ['did:ad:note', 'did:ad:remade'],
      ['did:ad:gone'],
      ['did:ad:remade'],
    );
  });

  it.each([ErrorType.NotFound, ErrorType.Transport])(
    'only a confirmed node absence makes a restored drive local (%s)',
    async errorType => {
      const store = await signedInStore();
      const resource = new Resource(DRIVE);
      resource.error = new AtomicError('missing', errorType);
      store.resources.set(store.normalizeSubject(DRIVE), resource);
      const deps = fakeDeps();

      await restoreFromVault(store, DRIVE, deps);

      expect(store.isUnhostedDrive(DRIVE)).toBe(
        errorType === ErrorType.NotFound,
      );
    },
  );

  describe('a drive nobody confirmed missing', () => {
    const run = async (managed: boolean, hosted: boolean) => {
      vi.mocked(fetchManagedInfo).mockResolvedValue({
        ...EMPTY_NODE_INFO,
        managed,
      });
      vi.mocked(getManagedEnrollments).mockResolvedValue(
        hosted
          ? [{ drive_subject: DRIVE, agent_subject: null, status: 'Active' }]
          : [],
      );
      const store = await signedInStore();

      await restoreFromVault(store, DRIVE, fakeDeps());

      return store.isUnhostedDrive(DRIVE);
    };

    // Enrollments list Cloud Server hosting only, so a self-hosted server
    // with a Vault backup has none and must keep saving to its server.
    it('stays on a self-hosted server', async () => {
      expect(await run(false, false)).toBe(false);
    });

    it('becomes local on a managed node that does not host it', async () => {
      expect(await run(true, false)).toBe(true);
    });

    it('stays on the managed node that hosts it', async () => {
      expect(await run(true, true)).toBe(false);
    });
  });

  it('reloads the restored drive, so a lookup from before the restore stops answering', async () => {
    const store = await signedInStore();
    const reopenDrive = vi.fn(async () => undefined);

    await restoreFromVault(store, DRIVE, fakeDeps({ reopenDrive }));

    expect(reopenDrive).toHaveBeenCalledWith(store, DRIVE);
  });

  it('reports failure and skips reopening when the vault restored nothing', async () => {
    const store = await signedInStore();
    const reopenDrive = vi.fn(async () => undefined);
    const deps = fakeDeps({
      reopenDrive,
      restoreDrive: vi.fn(async () => ({
        packsRead: 1,
        objectsSkipped: 0,
        objectsUnreadable: 0,
        resourcesRestored: 0,
        tombstonesApplied: 0,
      })),
    });

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe('failed');
    expect(reopenDrive).not.toHaveBeenCalled();
  });

  /** The device now holds the key: later edits back up without re-enrolling. */
  it('remembers the key so the next backup skips enrollment', async () => {
    const store = await signedInStore();
    const deps = fakeDeps();

    await restoreFromVault(store, DRIVE, deps);
    await ensureVaultBackup(store, DRIVE, deps);

    expect(deps.setUpVaultForDrive).not.toHaveBeenCalled();
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
  });

  it('is no-backup without a session, so sign-in falls through quietly', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ hasAccount: vi.fn(async () => false) });

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe(
      'no-backup',
    );
    expect(deps.listVaultDrives).not.toHaveBeenCalled();
    // The database wait is the long one (up to 20s); a device with no session
    // must not sit through it to hear "no".
    expect(deps.db).not.toHaveBeenCalled();
  });

  it('is no-backup for a drive the account never enrolled', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({ listVaultDrives: vi.fn(async () => []) });

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe(
      'no-backup',
    );
    expect(deps.restoreDrive).not.toHaveBeenCalled();
  });

  /** Zero resources restored looks exactly like a failed restore on screen. */
  it('is no-backup for an enrollment with nothing confirmed in it', async () => {
    const store = await signedInStore();
    const deps = fakeDeps({
      getVaultState: vi.fn(async () => ({
        enrollment,
        lanes: {},
        checkpoints: [],
        pending_uploads: 0,
        confirmed_objects: 0,
      })),
    });

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe(
      'no-backup',
    );
    expect(deps.restoreDrive).not.toHaveBeenCalled();
  });

  it('reports a failed download instead of throwing', async () => {
    const store = await signedInStore();
    const resource = new Resource(DRIVE);
    resource.error = new AtomicError('missing', ErrorType.NotFound);
    store.resources.set(store.normalizeSubject(DRIVE), resource);
    const deps = fakeDeps({
      restoreDrive: vi.fn(async () => {
        throw new Error('403');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe('failed');
    expect(store.isUnhostedDrive(DRIVE)).toBe(false);
    // A real failure on a live page is still worth saying out loud.
    expect(warn).toHaveBeenCalledWith(
      '[cloud-vault] restore failed',
      expect.anything(),
    );
    warn.mockRestore();
  });

  /**
   * Navigating away cancels the restore's own requests, which reject as
   * `TypeError: Failed to fetch`. Warning about that paints every interrupted
   * restore as broken — and in a suite that fails on unexpected console output,
   * as a red test.
   */
  it('stays quiet when the document is discarded mid-restore', async () => {
    // Build the store before the stub: a stubbed `window` has no
    // `localStorage`, and the Store constructor reads it.
    const store = await signedInStore();
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    const deps = fakeDeps({
      restoreDrive: vi.fn(async () => {
        page.dispatchEvent(new Event('pagehide'));
        throw new TypeError('Failed to fetch');
      }),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect((await restoreFromVault(store, DRIVE, deps)).status).toBe('failed');
    expect(warn).not.toHaveBeenCalled();

    warn.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe('watchForVaultBackups', () => {
  function fakeWindow() {
    const listeners = new Map<string, () => void>();
    const doc = {
      visibilityState: 'visible',
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(`document:${name}`, fn),
      removeEventListener: (name: string) =>
        listeners.delete(`document:${name}`),
    };
    const win = {
      document: doc,
      addEventListener: (name: string, fn: () => void) =>
        listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    };

    return { win: win as unknown as Window, doc, listeners };
  }

  it('uses the saved resource’s drive even when another drive is open', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    const other = 'atomic:background';
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    store.registerUnhostedDrive(other);
    const deps = fakeDeps();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      window: null,
    });
    await vi.advanceTimersByTimeAsync(20);
    const calls = vi.mocked(deps.runVaultBackup);
    calls.mockClear();

    const edited = new Resource('atomic:edited');
    await edited.set('https://atomicdata.dev/properties/drive', other, false);
    store.addResource(edited);
    store.notifyResourceSaved(edited);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls.mock.calls.map(([args]) => args.driveSubject)).toEqual([
      other,
    ]);
    calls.mockClear();

    store.removeResource(edited.subject);
    await vi.advanceTimersByTimeAsync(20);
    expect(calls.mock.calls.map(([args]) => args.driveSubject)).toEqual([
      other,
    ]);
    stop();
  });

  it.each([true, false])(
    'keeps desktop origins separate when switching before the timer (local first %s)',
    async localFirst => {
      vi.useFakeTimers();
      const store = await signedInStore();
      const local = 'atomic:local';
      const remote = 'atomic:remote';

      const select = (embedded: boolean) => {
        store.setServerUrl(
          embedded ? 'http://localhost:9883' : 'https://server.example',
        );
        store.setDrive(embedded ? local : remote);
      };

      vi.stubGlobal(
        'window',
        Object.assign(new EventTarget(), {
          __TAURI_INTERNALS__: {},
          location: { protocol: 'tauri:', hostname: 'localhost' },
        }),
      );
      select(localFirst);
      const deps = fakeDeps({ listVaultDrives: vi.fn(async () => []) });
      const stop = watchForVaultBackups(store, deps, {
        idleMs: 10,
        window: null,
      });
      select(!localFirst);
      await vi.advanceTimersByTimeAsync(20);
      expect(
        vi
          .mocked(deps.runVaultBackup)
          .mock.calls.map(([args]) => args.driveSubject),
      ).toEqual([local]);
      stop();
    },
  );

  it('backs up during continuous editing by the maximum delay', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 1000,
      maxWaitMs: 2000,
      window: null,
    });

    for (let i = 0; i < 5; i++) {
      store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(deps.runVaultBackup).toHaveBeenCalled();
    stop();
  });

  it('retains pending backups when switching drives', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    const other = 'did:ad:drive:other';
    store.registerUnhostedDrive(DRIVE);
    store.registerUnhostedDrive(other);
    store.setDrive(DRIVE);
    const deps = fakeDeps();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 1000,
      window: null,
    });
    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    store.setDrive(other);
    store.notifyResourceSaved(store.getResourceLoading(`${other}/doc`));
    await vi.advanceTimersByTimeAsync(1100);
    expect(
      vi
        .mocked(deps.runVaultBackup)
        .mock.calls.map(([args]) => args.driveSubject),
    ).toEqual(expect.arrayContaining([DRIVE, other]));
    stop();
  });

  it('keeps backing up local drives while remote enrollment discovery retries', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    const local = 'did:ad:drive:local';
    store.registerUnhostedDrive(local);
    store.setDrive(DRIVE);
    const deps = fakeDeps();
    vi.mocked(deps.listVaultDrives).mockRejectedValueOnce(new Error('offline'));
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      retryMs: 1000,
      window: null,
    });

    try {
      store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
      store.setDrive(local);
      store.notifyResourceSaved(store.getResourceLoading(`${local}/doc`));
      const saved = () =>
        vi
          .mocked(deps.runVaultBackup)
          .mock.calls.map(([args]) => args.driveSubject);

      await vi.advanceTimersByTimeAsync(50);
      expect(saved()).toEqual([local]);
      await vi.advanceTimersByTimeAsync(1100);
      expect(saved()).toContain(DRIVE);
    } finally {
      stop();
    }
  });

  it('retries when the account becomes available without another edit', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps({ hasAccount: vi.fn(async () => false) });
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      retryMs: 100,
      window: null,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    vi.mocked(deps.hasAccount).mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(110);
    expect(deps.runVaultBackup).toHaveBeenCalled();
    stop();
  });

  it('rediscovers an existing enrollment after reload without an edit', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    const deps = fakeDeps();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 10,
      window: null,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(deps.listVaultDrives).toHaveBeenCalled();
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
    stop();
  });

  it('recognizes Tauri embedded nodes but excludes external servers', async () => {
    const local = new Store({
      serverUrl: 'http://localhost:9883',
      connect: false,
    });
    const remote = new Store({
      serverUrl: 'https://example.com',
      connect: false,
    });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {},
      location: { protocol: 'tauri:', hostname: 'localhost' },
    });

    try {
      expect(isEmbeddedVaultDrive(local)).toBe(true);
      expect(isEmbeddedVaultDrive(remote)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retries pending work immediately when connectivity returns', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps({ hasAccount: vi.fn(async () => false) });
    const { win, listeners } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, { idleMs: 10, window: win });
    await vi.advanceTimersByTimeAsync(20);
    vi.mocked(deps.hasAccount).mockResolvedValue(true);
    listeners.get('online')!();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
    stop();
  });

  it('backs the open unhosted drive up once the edits stop', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps();
    const { win } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 1000,
      window: win,
    });

    const resource = store.getResourceLoading(`${DRIVE}/doc`);
    store.notifyResourceSaved(resource);
    await vi.advanceTimersByTimeAsync(500);
    store.notifyResourceSaved(resource);
    await vi.advanceTimersByTimeAsync(500);

    // A burst of edits is one backup, not one per pause.
    expect(deps.runVaultBackup).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);

    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
    stop();
  });

  /** A drive on a server is that server's to keep; only ours get a copy. */
  it('ignores edits in a drive that is neither unhosted nor enrolled', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    const deps = fakeDeps({ listVaultDrives: vi.fn(async () => []) });
    const { win } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, { idleMs: 10, window: win });

    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    await vi.advanceTimersByTimeAsync(50);

    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    stop();
  });

  it('backs up an enrolled drive that is not unhosted', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    const deps = fakeDeps();
    await ensureVaultBackup(store, DRIVE, deps);
    const { win } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, { idleMs: 10, window: win });

    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    await vi.advanceTimersByTimeAsync(50);

    expect(deps.runVaultBackup).toHaveBeenCalledTimes(2);
    stop();
  });

  it('flushes a pending backup when the tab goes to the background', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps();
    const { win, doc, listeners } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, {
      idleMs: 60_000,
      window: win,
    });

    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    doc.visibilityState = 'hidden';
    listeners.get('document:visibilitychange')!();
    await vi.advanceTimersByTimeAsync(0);

    expect(deps.runVaultBackup).toHaveBeenCalledTimes(1);
    stop();
  });

  it('stops listening once unsubscribed', async () => {
    vi.useFakeTimers();
    const store = await signedInStore();
    store.setDrive(DRIVE);
    store.registerUnhostedDrive(DRIVE);
    const deps = fakeDeps();
    const { win, listeners } = fakeWindow();
    const stop = watchForVaultBackups(store, deps, { idleMs: 10, window: win });

    store.notifyResourceSaved(store.getResourceLoading(`${DRIVE}/doc`));
    stop();
    await vi.advanceTimersByTimeAsync(50);

    expect(deps.runVaultBackup).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
  });
});

describe('backUpOwnDrives', () => {
  it("backs up the personal drive and the unhosted drives its owner made, also off the list, nobody else's", async () => {
    const store = await signedInStore();
    const me = store.getAgent()!;
    const drives: Record<string, Record<string, unknown>> = {
      'did:ad:home': {
        [server.properties.drives]: [
          'did:ad:home',
          'did:ad:welcome',
          'did:ad:theirs',
          'did:ad:hosted',
        ],
      },
      'atomic:welcome': { [core.properties.write]: [me.subject] },
      // Taken off the list.
      'atomic:removed': { [core.properties.write]: [me.subject] },
      'atomic:theirs': {
        [core.properties.write]: ['did:ad:agent:someone', me.subject],
      },
      'did:ad:hosted': { [core.properties.write]: [me.subject] },
    };
    vi.spyOn(store, 'getResource').mockImplementation(
      async subject =>
        ({
          error: undefined,
          get: (prop: string) => drives[subject]?.[prop],
          hasClasses: () => subject in drives,
          getSubject: () => subject,
        }) as never,
    );
    for (const drive of [
      'did:ad:home',
      'did:ad:welcome',
      'did:ad:theirs',
      'did:ad:removed',
      'did:ad:gone',
    ])
      store.registerUnhostedDrive(drive);
    const deps = fakeDeps();

    const outcomes = await backUpOwnDrives(store, me, deps);

    expect(
      vi
        .mocked(deps.setUpVaultForDrive)
        .mock.calls.map(([args]) => args.driveSubject),
    ).toEqual(['did:ad:home', 'atomic:welcome', 'atomic:removed']);
    expect(outcomes.map(o => o.status)).toEqual(Array(3).fill('backed-up'));
    expect(isBackedUpInVault('did:ad:welcome')).toBe(true);
    expect(isBackedUpInVault('did:ad:theirs')).toBe(false);
  });

  it('leaves the drive unconfirmed when the backup cannot run', async () => {
    const store = await signedInStore();
    vi.spyOn(store, 'getResource').mockImplementation(
      async () => ({ error: undefined, get: () => undefined }) as never,
    );
    const deps = fakeDeps({ hasAccount: vi.fn(async () => false) });

    const outcomes = await backUpOwnDrives(store, store.getAgent()!, deps);

    expect(outcomes).toEqual([
      { status: 'skipped', reason: 'no account session' },
    ]);
    expect(isBackedUpInVault('did:ad:home')).toBe(false);
  });
});

describe('restoreListedDrives', () => {
  const homeListing = async (drives: string[]) => {
    const store = await signedInStore();
    vi.spyOn(store, 'getResource').mockImplementation(
      async subject =>
        ({
          error: undefined,
          get: (prop: string) =>
            subject === 'did:ad:home' && prop === server.properties.drives
              ? drives
              : undefined,
        }) as never,
    );

    return store;
  };

  it('brings back the listed drives this account backs up, and only those', async () => {
    const store = await homeListing([
      'did:ad:home',
      DRIVE,
      'did:ad:not-backed-up',
      'did:ad:already-here',
    ]);
    store.registerUnhostedDrive('did:ad:already-here');
    vi.spyOn(store, 'getLocalResource').mockImplementation(async subject => {
      if (subject !== 'did:ad:already-here') throw new Error('Missing locally');

      return new Resource(subject);
    });
    const deps = fakeDeps({
      listVaultDrives: vi.fn(async () => [
        enrollment,
        { ...enrollment, drive_subject: 'did:ad:already-here' },
        { ...enrollment, drive_subject: 'did:ad:home' },
      ]),
    });

    const outcomes = await restoreListedDrives(store, 'did:ad:home', deps);

    expect(outcomes.map(o => o.status)).toEqual(['restored']);
    expect(
      vi
        .mocked(deps.restoreDrive)
        .mock.calls.map(([args]) => args.driveSubject),
    ).toEqual([DRIVE]);
    expect(isBackedUpInVault(DRIVE)).toBe(true);
  });

  it('restores a listed drive whose unhosted marker outlived its data', async () => {
    const store = await homeListing(['did:ad:home', DRIVE]);
    store.registerUnhostedDrive(DRIVE);
    vi.spyOn(store, 'getLocalResource').mockRejectedValue(
      new Error('Missing locally'),
    );
    const deps = fakeDeps();

    const outcomes = await restoreListedDrives(store, 'did:ad:home', deps);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['restored']);
    expect(deps.restoreDrive).toHaveBeenCalledOnce();
  });

  it('counts the drives it is going to fetch, and offers a failed one again', async () => {
    const [one, two] = ['atomic:one', 'atomic:two'];
    const store = await homeListing([
      'did:ad:home',
      one,
      'atomic:elsewhere',
      two,
    ]);
    vi.spyOn(store, 'getLocalResource').mockRejectedValue(new Error('Missing'));
    vi.spyOn(store, 'privateDriveSubject').mockResolvedValue('did:ad:home');
    const agent = store.getAgent()!.subject!;
    const seen: Partial<DriveTransfers>[] = [];

    const look = () => {
      const { total, done, fraction, current } = getDriveTransfers(agent);
      seen.push({ total, done, fraction, current });
    };

    let fail = true;
    const deps = fakeDeps({
      listVaultDrives: vi.fn(async () => [
        { ...enrollment, drive_subject: one, drive_name: 'First' },
        { ...enrollment, drive_subject: two, drive_name: 'Second' },
      ]),
      restoreDrive: vi.fn(async args => {
        look();
        args.onProgress?.(1, 2);
        look();
        if (args.driveSubject === two && fail)
          throw new TypeError('Failed to fetch');

        return {
          packsRead: 1,
          objectsSkipped: 0,
          objectsUnreadable: 0,
          resourcesRestored: 3,
          tombstonesApplied: 0,
        };
      }),
    });

    await restoreListedDrives(store, 'did:ad:home', deps);

    const first = { drive: one, name: 'First' };
    const second = { drive: two, name: 'Second' };
    expect(seen).toEqual([
      { total: 2, done: 0, fraction: undefined, current: first },
      { total: 2, done: 0, fraction: 0.25, current: first },
      { total: 2, done: 1, fraction: undefined, current: second },
      { total: 2, done: 1, fraction: 0.75, current: second },
    ]);
    const { total, failed } = getDriveTransfers(agent);
    expect(total).toBe(0);
    expect(failed).toMatchObject([{ ...second, error: expect.any(TypeError) }]);
    expect(getDriveTransfers('atomic:agent:someone-else').failed).toEqual([]);

    fail = false;
    await failed[0].retry();
    expect(getDriveTransfers(agent).failed).toEqual([]);
    expect(isBackedUpInVault(two)).toBe(true);
  });

  it.each([
    ['still missing', false, 2],
    ['here all along', true, 1],
  ])(
    'settles a restore another tab blocked once the database is free: %s',
    async (_, here, restores) => {
      const store = await homeListing(['did:ad:home', DRIVE]);
      const read = vi
        .spyOn(store, 'getLocalResource')
        .mockRejectedValue(new Error('Blocked'));
      const agent = store.getAgent()!.subject!;
      const deps = fakeDeps();
      vi.mocked(deps.restoreDrive).mockRejectedValueOnce(new Error('Blocked'));

      setDatabaseBlocked(true);
      await restoreListedDrives(store, 'did:ad:home', deps);
      expect(getDriveTransfers(agent).failed).toHaveLength(1);

      if (here) read.mockResolvedValue(await store.getResource('did:ad:home'));
      setDatabaseBlocked(false);
      await vi.waitFor(() =>
        expect(getDriveTransfers(agent).failed).toEqual([]),
      );
      expect(deps.restoreDrive).toHaveBeenCalledTimes(restores);
    },
  );

  it.each([
    ['taking it over works at once', false],
    ['it is only reported blocked later', true],
  ])(
    'tries again by itself when the database call failed and %s',
    async (_, reported) => {
      const store = await homeListing(['did:ad:home', DRIVE]);
      const held = Object.assign(new Error('timed out'), {
        name: DATABASE_HELD_ERROR_NAME,
      });
      const read = vi.spyOn(store, 'getLocalResource').mockRejectedValue(held);
      const agent = store.getAgent()!.subject!;
      const deps = fakeDeps();
      vi.mocked(deps.restoreDrive).mockImplementationOnce(async () => {
        if (!reported) read.mockRejectedValue(new Error('Missing'));
        throw held;
      });

      await restoreListedDrives(store, 'did:ad:home', deps);

      if (reported) {
        await Promise.resolve();
        expect(getDriveTransfers(agent).failed).toHaveLength(1);
        setDatabaseBlocked(true);
        read.mockRejectedValue(new Error('Missing'));
        setDatabaseBlocked(false);
      }

      await vi.waitFor(() =>
        expect(getDriveTransfers(agent).failed).toEqual([]),
      );
      expect(deps.restoreDrive).toHaveBeenCalledTimes(2);
    },
  );

  it('says so when it could not look up which drives there are', async () => {
    const store = await homeListing(['did:ad:home', DRIVE]);
    vi.spyOn(store, 'getLocalResource').mockRejectedValue(new Error('Missing'));
    const agent = store.getAgent()!.subject!;
    const list = vi.fn(async () => [enrollment]);
    list.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const deps = fakeDeps({ listVaultDrives: list });

    await restoreListedDrives(store, 'did:ad:home', deps);
    const { failed } = getDriveTransfers(agent);
    expect(failed).toHaveLength(1);
    expect(failed[0].drive).toBeUndefined();

    await failed[0].retry();
    expect(getDriveTransfers(agent).failed).toEqual([]);
    expect(deps.restoreDrive).toHaveBeenCalledOnce();
  });

  it('asks nothing when the home lists no other drive, or there is no account', async () => {
    const deps = fakeDeps();
    await restoreListedDrives(
      await homeListing(['did:ad:home']),
      'did:ad:home',
      deps,
    );
    expect(deps.listVaultDrives).not.toHaveBeenCalled();

    const signedOut = fakeDeps({ hasAccount: vi.fn(async () => false) });
    expect(
      await restoreListedDrives(
        await homeListing(['did:ad:home', DRIVE]),
        'did:ad:home',
        signedOut,
      ),
    ).toEqual([]);
    expect(signedOut.listVaultDrives).not.toHaveBeenCalled();
  });
});

it('automatic restore does not import after signing out during key recovery', async () => {
  const store = await signedInStore();
  const deps = fakeDeps({
    recoverDriveKey: vi.fn(async () => {
      store.setAgent(undefined);

      return { driveKey: KEY, keyEpoch: 1 };
    }),
  });
  const result = await restoreFromVault(store, DRIVE, deps);
  expect(store.getAgent()?.subject).toBeUndefined();
  expect(deps.restoreDrive).not.toHaveBeenCalled();
  expect(result.status).toBe('failed');
  expect(isBackedUpInVault(DRIVE)).toBe(false);
});

it('automatic restore reports unreadable objects as partial', async () => {
  const store = await signedInStore();
  const deps = fakeDeps({
    restoreDrive: vi.fn(async () => ({
      packsRead: 1,
      objectsSkipped: 0,
      objectsUnreadable: 1,
      resourcesRestored: 3,
      tombstonesApplied: 0,
    })),
  });
  const result = await restoreFromVault(store, DRIVE, deps);
  expect(result).toMatchObject({
    status: 'partial',
    error: { message: expect.stringContaining('restoring again is safe') },
  });
  expect(isBackedUpInVault(DRIVE)).toBe(false);
});

it('automatic restore continues when sign-in announces the same account', async () => {
  const store = await signedInStore();
  const deps = fakeDeps({
    accountEmail: vi.fn(async () => 'same@example.com'),
    recoverDriveKey: vi.fn(async () => {
      noteManagedSessionChanged();

      return { driveKey: KEY, keyEpoch: 1 };
    }),
  });
  const result = await restoreFromVault(store, DRIVE, deps);
  expect(deps.restoreDrive).toHaveBeenCalled();
  expect(result.status).toBe('restored');
});

it('automatic restore stops before import when another account signs in', async () => {
  const store = await signedInStore();
  const accountEmail = vi.fn(async () => 'first@example.com');
  const deps = fakeDeps({
    accountEmail,
    recoverDriveKey: vi.fn(async () => {
      accountEmail.mockResolvedValue('second@example.com');
      noteManagedSessionChanged();

      return { driveKey: KEY, keyEpoch: 1 };
    }),
  });
  const result = await restoreFromVault(store, DRIVE, deps);
  expect(deps.restoreDrive).not.toHaveBeenCalled();
  expect(result.status).toBe('failed');
});

describe('files that follow a restored drive', () => {
  const documents = {
    packsRead: 1,
    objectsSkipped: 0,
    objectsUnreadable: 0,
    resourcesRestored: 3,
    tombstonesApplied: 0,
  };
  const all = { restored: 2, present: 0, missing: 0, unreadable: 0 };

  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    });
    vi.spyOn(toast, 'error').mockReturnValue('');
  });

  /** A store that restored its drive, with the files still under way. */
  async function restoredWithFilesPending(
    overrides: Partial<VaultAutoBackupDeps> = {},
  ) {
    const store = await signedInStore();
    const files = Promise.withResolvers<BlobRestoreOutcome | undefined>();
    const restoreDriveFiles = vi.fn(
      async (_args: { beforeImport?: () => void | Promise<void> }) => all,
    );
    const deps = fakeDeps({
      restoreDrive: vi.fn(async () => ({
        ...documents,
        files: files.promise,
      })),
      pullDrive: vi.fn(async () => ({
        status: 'up-to-date' as const,
        objects: 0,
        changedSubjects: [],
        removedSubjects: [],
        replacedSubjects: [],
      })),
      restoreFiles: restoreDriveFiles as never,
      ...overrides,
    });
    const result = await restoreFromVault(store, DRIVE, deps);

    return { store, deps, files, result, restoreDriveFiles };
  }

  it('opens the drive before its files are here, and stays quiet when they arrive', async () => {
    const { result, files, store, deps, restoreDriveFiles } =
      await restoredWithFilesPending();
    expect(result.status).toBe('restored');
    expect(isBackedUpInVault(DRIVE)).toBe(true);

    // Under way in this tab: a backup pass does not start them again.
    await ensureVaultBackup(store, DRIVE, deps);
    expect(restoreDriveFiles).not.toHaveBeenCalled();

    // Nor does the Sync page call them missing, until they are done.
    const agent = store.getAgent()?.subject;
    const during: boolean[] = [];
    const off = onVaultChanged(drive =>
      during.push(isFetchingVaultFiles(drive, agent)),
    );
    expect(isFetchingVaultFiles(DRIVE, agent)).toBe(true);
    files.resolve(all);
    await vi.waitFor(() => expect(during).toEqual([false]));
    off();
    await vi.waitFor(async () => {
      await ensureVaultBackup(store, DRIVE, deps);
      expect(localStorage.getItem('atomic.vault.pendingFiles')).toBe('[]');
    });
    expect(restoreDriveFiles).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([
    { ...all, missing: 1 },
    { ...all, unreadable: 1 },
  ])('says at the end that files are not back: %o', async outcome => {
    const { files } = await restoredWithFilesPending();
    expect(toast.error).not.toHaveBeenCalled();
    files.resolve(outcome);
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        expect.objectContaining({
          id: 'incomplete-restore-files',
          duration: Infinity,
        }),
      ),
    );
  });

  it('goes on with them in a later backup pass when the network went', async () => {
    const { files, store, deps, restoreDriveFiles } =
      await restoredWithFilesPending();
    files.reject(new TypeError('Failed to fetch'));
    await vi.waitFor(async () => {
      await ensureVaultBackup(store, DRIVE, deps);
      expect(restoreDriveFiles).toHaveBeenCalledOnce();
    });
    expect(restoreDriveFiles).toHaveBeenCalledWith(
      expect.objectContaining({
        driveSubject: DRIVE,
        drivePseudonym: PSEUDONYM,
        driveKey: KEY,
      }),
    );
    // Not the files of someone who signed in since.
    store.setAgent(undefined);
    await expect(
      restoreDriveFiles.mock.calls[0][0].beforeImport!(),
    ).rejects.toThrow(/aborted/);

    expect(toast.error).not.toHaveBeenCalled();
    expect(localStorage.getItem('atomic.vault.pendingFiles')).toBe('[]');
  });

  it('keeps checking the account while the files come in', async () => {
    let check: (() => void | Promise<void>) | undefined;
    const files = Promise.withResolvers<undefined>();
    const accountEmail = vi.fn(async () => 'first@example.com');
    await restoredWithFilesPending({
      accountEmail,
      restoreDrive: vi.fn(async ({ beforeImport }) => {
        check = beforeImport;

        return { ...documents, files: files.promise };
      }),
    });
    await check!();
    accountEmail.mockResolvedValue('second@example.com');
    noteManagedSessionChanged();
    await expect(check!()).rejects.toThrow(VaultSessionEndedError);
    files.resolve(undefined);
  });
});
