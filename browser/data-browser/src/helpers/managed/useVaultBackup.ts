import { getManagedApiBase } from './api';
import { invalidateResourceVaultProof } from './vaultResourceSync';
import { BACKUP_DAY_MS } from '../driveProtection';
import { StoreEvents, type Store } from '@tomic/react';
import {
  getManagedAccount,
  onManagedLogout,
  onManagedSessionChanged,
} from './session';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  agentVaultProof,
  compactVaultBackup,
  type CompactResult,
  disableVault,
  getVaultDriveSummary,
  getVaultState,
  listVaultDrives,
  recoverDriveKey,
  restoreDrive,
  runVaultBackup,
  setUpVaultForDrive,
  type DriveKeyHandle,
  type RestoreOutcome,
  type VaultCapableDb,
  type VaultDriveState,
  type VaultEnrollment,
  type VaultKeyOps,
  type VaultProofSigner,
} from './vault';
import {
  fetchVaultBackupFile,
  pickVaultFileTarget,
  restoreDriveFromFile,
  suggestedFileName,
} from './vaultFile';
import { restoreDriveToSnapshot } from './vaultRestore';
import {
  notifyVaultChanged,
  onVaultChanged,
  setVaultOptOut,
} from './vaultAutoBackup';
import { confirmFirstVaultBackup } from './vaultFirstBackupStatus';
import {
  repairDriveFiles,
  type FileRepairOutcome,
  type FileRepairProgress,
} from './vaultFileRepair';

/**
 * Cloud Vault state for one drive, ready to bind to a UI.
 *
 * The drive key is held in memory for the session and never persisted here.
 * Its durable home is the wrapped envelope on the control plane, which only the
 * account's agent secret opens — so a reload simply fetches and unwraps it
 * again rather than keeping a decrypted copy anywhere a script could reach.
 */
export type VaultStatus =
  | { state: 'loading' }
  | { state: 'unavailable'; reason: string }
  | { state: 'off' }
  /**
   * Backed up by another account. Members see that the drive is covered, and
   * by whom; managing it stays with the account that turned it on.
   */
  | {
      state: 'other';
      backedUpBy: string | null;
      lastBackupAt: number | null;
      suspended: boolean;
    }
  | { state: 'on'; enrollment: VaultEnrollment; details: VaultDriveState };

export type UseVaultBackup = {
  status: VaultStatus;
  busy: boolean;
  error: string | null;
  /** This device's public key, to mark its row in the storage dialog. */
  devicePubkey: string | null;
  enable: () => Promise<void>;
  disable: () => Promise<void>;
  backupNow: () => Promise<void>;
  /**
   * Take a fresh full checkpoint of the backup, then free what it replaced.
   * `includeUndoWindow` ("Discard history") also gives up recently deleted
   * items and the backup's edit history (the checkpoint keeps only the current
   * state), and must only be passed after the person confirmed it. Resolves to null when it failed
   * (`error` says why).
   */
  compact: (includeUndoWindow: boolean) => Promise<CompactResult | null>;
  /**
   * Bring the drive back from the vault. Without a snapshot id that merges
   * everything stored into this device (a new or empty device). With one it
   * overwrites the drive with its state at that snapshot, as new changes that
   * sync to every device; what was added since goes to the Trash.
   */
  restore: (snapshotId?: string) => Promise<RestoreOutcome | null>;
  /**
   * Save the sealed backup to this device as one `.atomic-vault` file. Resolves
   * to `'saved'`, `'cancelled'` (no location chosen), `'empty'` (nothing is
   * backed up yet) or null on failure (`error` says why).
   */
  downloadBackup: () => Promise<'saved' | 'cancelled' | 'empty' | null>;
  /** Restore from such a file. Nothing is uploaded. */
  restoreFromFile: (file: File) => Promise<RestoreOutcome | null>;
  /** 0–1 while a restore is downloading, otherwise null. */
  restoreProgress: number | null;
  canRecoverFiles: boolean;
  recoverMissingFiles: () => Promise<FileRepairOutcome | null>;
  cancelFileRecovery: () => void;
  fileRecoveryProgress: FileRepairProgress | null;
  fileRecoveryResult: FileRepairOutcome | null;
  fileRecoveryError: string | null;
  /**
   * Re-read the enrollment and vault state. For a screen that knows something
   * changed on the control-plane side that no store event reports — a session
   * that did not exist when the first read said `unavailable`.
   */
  refresh: () => Promise<void>;
};

/**
 * What the vault is still waiting on, in words a reader can act on.
 *
 * Each of these is a legitimate "not yet" for a moment and a permanent state
 * after that — a server that serves no wasm bundle, a signed-out store, a
 * drive that never resolves. The panel rendered nothing for either case, so a
 * device that would never be ready looked identical to one still starting,
 * forever, with nothing on screen to say so.
 *
 * Pure and exported so the wording is testable without rendering a hook.
 */
export function describeMissingVaultInputs(inputs: {
  db: unknown;
  keys: unknown;
  driveSubject: unknown;
  agentSubject: unknown;
  signer: unknown;
  devicePubkey: unknown;
}): string[] {
  return [
    !inputs.db && 'no local database',
    !inputs.keys && 'the encryption keys did not load',
    !inputs.driveSubject && 'no drive is open',
    !(inputs.agentSubject && inputs.signer) && 'not signed in',
    !inputs.devicePubkey && 'this device has no identity yet',
  ].filter(Boolean) as string[];
}

/**
 * After a cloud restore, make sure the drive resource itself arrived.
 *
 * A backup can hold the drive's contents without the drive (the device that
 * wrote it never held the drive resource). The import then "succeeds", the
 * page falls back to the offer and the button seems to do nothing. Throwing
 * lets `run` show the reason. A db that cannot read resources is not checked.
 *
 * The wording avoids "ClientDb": VaultRestoreAction rewrites any error that
 * mentions it into a storage-busy hint.
 */
export const RESTORE_MISSING_DRIVE =
  'This backup does not contain the drive itself';

/**
 * The restore worked but the drive resource is not in the backup. `run()` keeps
 * only the message, so callers recognise it by {@link RESTORE_MISSING_DRIVE}.
 */
export class RestoreMissingDriveError extends Error {
  constructor(resourcesRestored: number) {
    const n = resourcesRestored;

    super(
      `This backup does not contain the drive itself (${n} ${n === 1 ? 'resource' : 'resources'} restored), so it cannot be opened from it. Back it up again from a device that has the drive, then try again.`,
    );
    this.name = /* @wc-ignore */ 'RestoreMissingDriveError';
  }
}

export async function assertRestoredDriveReadable(
  db: Pick<VaultCapableDb, 'getResourceWithSnapshot'>,
  drive: string,
  outcome: Pick<RestoreOutcome, 'resourcesRestored'>,
  driveReadable?: (drive: string) => Promise<boolean>,
): Promise<void> {
  let readable: boolean;

  if (driveReadable) {
    readable = await driveReadable(drive);
  } else if (db.getResourceWithSnapshot) {
    readable = Boolean((await db.getResourceWithSnapshot(drive)).jsonAd);
  } else {
    return;
  }

  if (readable) return;

  throw new RestoreMissingDriveError(outcome.resourcesRestored);
}

/**
 * How long the inputs get to arrive before the panel says so instead.
 *
 * Generous: the wasm bundle and the device id are async on a cold load, and a
 * panel that flashed an error before settling would be worse than the silence
 * it replaces.
 */
const READINESS_GRACE_MS = 6_000;

export function useVaultBackup({
  db,
  keys,
  driveSubject,
  agentSubject,
  signer,
  proofMessage,
  devicePubkey,
  getDisplayMetadata,
  store,
  driveReadable,
  tryPeers,
}: {
  /**
   * Whether the drive resource can be read after a cloud restore. For a db
   * that has no resource reader of its own (the node on the desktop and
   * Android apps); used instead of the db's reader when given.
   */
  driveReadable?: (drive: string) => Promise<boolean>;
  /** Needed to restore a snapshot: the overwrite goes through its resources. */
  store?: Store;
  db: VaultCapableDb | null;
  keys: VaultKeyOps | null;
  driveSubject: string | null;
  agentSubject: string | null;
  /** Signs the derivation message. The private key is never handled here. */
  signer: VaultProofSigner | null;
  proofMessage: Uint8Array | null;
  devicePubkey: string | null;
  getDisplayMetadata?: () => Promise<{ name?: string; emoji?: string }>;
  tryPeers?: (hashes: string[], signal?: AbortSignal) => Promise<void>;
}): UseVaultBackup {
  const [status, setStatus] = useState<VaultStatus>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreProgress, setRestoreProgress] = useState<number | null>(null);
  const [fileRecoveryProgress, setFileRecoveryProgress] =
    useState<FileRepairProgress | null>(null);
  const [fileRecoveryResult, setFileRecoveryResult] =
    useState<FileRepairOutcome | null>(null);
  const [fileRecoveryError, setFileRecoveryError] = useState<string | null>(
    null,
  );
  const fileRecovery = useRef<AbortController | null>(null);
  const scopeGeneration = useRef(0);
  const refreshRequest = useRef(0);

  // Kept in a ref rather than state: it is not rendered, and putting a key in
  // state would put it in React DevTools for anyone with the page open.
  const driveKey = useRef<{
    drivePseudonym: string;
    agentSubject: string | null;
    generation: number;
    value: DriveKeyHandle;
  } | null>(null);
  const activePseudonym =
    status.state === 'on' ? status.enrollment.drive_pseudonym : null;
  const activeKeyEpoch =
    status.state === 'on' ? (status.enrollment.key_epoch ?? 1) : null;

  const ready = Boolean(
    db &&
    keys &&
    driveSubject &&
    agentSubject &&
    signer &&
    proofMessage &&
    devicePubkey,
  );
  const canRecoverFiles = Boolean(
    ready &&
    status.state === 'on' &&
    status.enrollment.drive_subject === driveSubject &&
    db?.vaultFileHashes &&
    db.vaultBlobPresent &&
    db.vaultBlobRestore &&
    tryPeers,
  );

  useEffect(() => {
    const clearScope = () => {
      scopeGeneration.current++;
      refreshRequest.current++;
      driveKey.current = null;
      fileRecovery.current?.abort();
      fileRecovery.current = null;
    };

    const invalidate = () => {
      clearScope();
      setFileRecoveryProgress(null);
      setFileRecoveryResult(null);
      setFileRecoveryError(null);
    };

    invalidate();
    const offLogout = onManagedLogout(invalidate);
    const offSession = onManagedSessionChanged(invalidate);

    return () => {
      clearScope();
      offLogout();
      offSession();
    };
  }, [
    agentSubject,
    db,
    driveSubject,
    activePseudonym,
    activeKeyEpoch,
    keys,
    signer,
    store,
  ]);

  const missing = describeMissingVaultInputs({
    db,
    keys,
    driveSubject,
    agentSubject,
    signer,
    devicePubkey,
  });

  const refresh = useCallback(async () => {
    if (!driveSubject) return;
    const request = ++refreshRequest.current;
    const current = () =>
      request === refreshRequest.current &&
      (!store || store.getAgent()?.subject === agentSubject);

    try {
      if (!(await getManagedAccount())) {
        if (!current()) return;
        setStatus({ state: 'off' });

        return;
      }

      const drives = await listVaultDrives();
      const enrollment = drives.find(d => d.drive_subject === driveSubject);
      if (!current()) return;

      if (!enrollment) {
        // Not ours does not mean not backed up: the account that pays may be
        // someone else. A control plane without this endpoint reads as off.
        const summary = await getVaultDriveSummary(driveSubject).catch(
          () => null,
        );
        if (!current()) return;

        setStatus(
          summary?.enabled && !summary.is_yours
            ? {
                state: 'other',
                backedUpBy: summary.backed_up_by,
                lastBackupAt: summary.last_backup_at,
                suspended: summary.suspended,
              }
            : { state: 'off' },
        );

        return;
      }

      const details = await getVaultState(enrollment.drive_pseudonym);
      if (!current()) return;

      if (agentSubject && details.confirmed_objects > 0) {
        confirmFirstVaultBackup(agentSubject, driveSubject);
      }

      setStatus({
        state: 'on',
        enrollment: details.enrollment ?? enrollment,
        details,
      });
    } catch (e) {
      // Not signed in, no portal configured, offline. All of these mean "we
      // cannot say", which is different from "backup is off" — showing an
      // enable button here would produce a confusing failure on click.
      if (current())
        setStatus({ state: 'unavailable', reason: (e as Error).message });
    }
  }, [agentSubject, driveSubject, store]);

  // The automatic path (sign-in, the boot watcher) may enrol this drive after
  // the first read came back "off"; re-read when it says so.
  useEffect(
    () =>
      onVaultChanged(changed => {
        if (changed === driveSubject) void refresh();
      }),
    [driveSubject, refresh],
  );

  useEffect(() => {
    if (ready) {
      void refresh();

      return;
    }

    setStatus({ state: 'loading' });

    // Stop calling it "loading" once it plainly is not. Everything `ready`
    // waits on either arrives within a second or two or never does, and
    // "loading" forever is indistinguishable from a feature that does not
    // exist — which is how the panel came to be invisible on a device with a
    // perfectly good local drive.
    const timer = setTimeout(() => {
      setStatus({
        state: 'unavailable',
        reason: `Cloud Vault is not available here: ${missing.join(', ')}.`,
      });
    }, READINESS_GRACE_MS);

    return () => clearTimeout(timer);
    // `missing` is derived from the same inputs as `ready`; listing it would
    // reset the timer on every render for no gain.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, refresh]);

  /** Make sure we hold the drive key, fetching and unwrapping if needed. */
  const ensureKey = useCallback(
    async (drivePseudonym: string): Promise<DriveKeyHandle> => {
      const generation = scopeGeneration.current;
      const cached = driveKey.current;

      if (
        cached?.drivePseudonym === drivePseudonym &&
        cached.agentSubject === agentSubject &&
        cached.generation === generation
      )
        return cached.value;

      const recovered = await recoverDriveKey({
        keys: keys!,
        drivePseudonym,
        agentSecret: await agentVaultProof(signer!, proofMessage!),
      });
      if (
        scopeGeneration.current !== generation ||
        (store && store.getAgent()?.subject !== agentSubject)
      )
        throw new DOMException('The account or drive changed.', 'AbortError');

      driveKey.current = {
        drivePseudonym,
        agentSubject,
        generation,
        value: recovered,
      };

      return recovered;
    },
    [agentSubject, keys, signer, proofMessage, store],
  );

  /** Drop the cached key and fetch the drive's current envelope. */
  const refreshKey = useCallback(
    async (drivePseudonym: string): Promise<DriveKeyHandle> => {
      driveKey.current = null;

      return ensureKey(drivePseudonym);
    },
    [ensureKey],
  );

  /** Run an action with a single busy flag and a readable error. */
  const run = useCallback(
    async <T>(action: () => Promise<T>): Promise<T | null> => {
      setBusy(true);
      setError(null);

      try {
        return await action();
      } catch (e) {
        setError((e as Error).message);

        return null;
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const enable = useCallback(async () => {
    await run(async () => {
      const {
        enrollment,
        driveKey: key,
        keyEpoch,
      } = await setUpVaultForDrive({
        metadata: await getDisplayMetadata?.(),
        keys: keys!,
        driveSubject: driveSubject!,
        agentSubject: agentSubject!,
        agentSecret: await agentVaultProof(signer!, proofMessage!),
      });
      driveKey.current = {
        drivePseudonym: enrollment.drive_pseudonym,
        agentSubject,
        generation: scopeGeneration.current,
        value: { driveKey: key, keyEpoch },
      };
      // Turning it on by hand lifts an earlier opt-out, so automatic backups
      // resume as well.
      setVaultOptOut(driveSubject!, false);
      // First backup immediately, so enabling produces something restorable
      // rather than an empty vault waiting on a tick the user cannot see.
      await runVaultBackup({
        store,
        db: db!,
        driveSubject: driveSubject!,
        drivePseudonym: enrollment.drive_pseudonym,
        devicePubkey: devicePubkey!,
        driveKey: key,
        driveKeyEpoch: keyEpoch,
        refreshDriveKey: () => refreshKey(enrollment.drive_pseudonym),
      });
      notifyVaultChanged(driveSubject!);
      await refresh();
    });
  }, [
    getDisplayMetadata,
    run,
    refreshKey,
    keys,
    driveSubject,
    agentSubject,
    signer,
    proofMessage,
    db,
    devicePubkey,
    refresh,
    store,
  ]);

  const disable = useCallback(async () => {
    if (status.state !== 'on') return;

    await run(async () => {
      const account = store
        ? await getManagedAccount({ fresh: true })
        : undefined;
      const scope =
        store && account && agentSubject && driveSubject && db
          ? {
              managedAccount: account.email,
              agent: agentSubject,
              portalUrl: getManagedApiBase(),
              drive: driveSubject,
              drivePseudonym: status.enrollment.drive_pseudonym,
              keyEpoch: status.enrollment.key_epoch ?? 1,
            }
          : undefined;
      await disableVault(status.enrollment.drive_pseudonym);
      driveKey.current = null;
      // Backup is on for everyone by default; switching it off here must not
      // be undone by the next sign-in (see vaultAutoBackup.ts).
      setVaultOptOut(driveSubject!, true);
      notifyVaultChanged(driveSubject!);
      if (store)
        try {
          await invalidateResourceVaultProof(
            store,
            status.enrollment.drive_pseudonym,
            scope && db ? { scope, db } : undefined,
          );
        } finally {
          // The remote switch already succeeded even if diagnostic cleanup fails.
          await refresh();
        }
      else await refresh();
    });
  }, [run, status, driveSubject, refresh, store, agentSubject, db]);

  const backupNow = useCallback(async () => {
    if (status.state !== 'on') return;

    await run(async () => {
      const key = await ensureKey(status.enrollment.drive_pseudonym);
      const lastBackupAt = status.enrollment.last_backup_at;

      await runVaultBackup({
        store,
        db: db!,
        driveSubject: driveSubject!,
        drivePseudonym: status.enrollment.drive_pseudonym,
        devicePubkey: devicePubkey!,
        driveKey: key.driveKey,
        driveKeyEpoch: key.keyEpoch,
        refreshDriveKey: () => refreshKey(status.enrollment.drive_pseudonym),
        // A manual backup renews an older recovery point even when there are
        // no new edits to upload.
        forceCheckpoint:
          !lastBackupAt || Date.now() - lastBackupAt * 1000 > BACKUP_DAY_MS,
      });
      notifyVaultChanged(driveSubject!);
      await refresh();
    });
  }, [
    run,
    status,
    ensureKey,
    refreshKey,
    db,
    driveSubject,
    devicePubkey,
    refresh,
    store,
  ]);

  const compact = useCallback(
    async (includeUndoWindow: boolean) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const drivePseudonym = status.enrollment.drive_pseudonym;
        const key = await ensureKey(drivePseudonym);
        const result = await compactVaultBackup({
          drivePseudonym,
          includeUndoWindow,
          runBackup: ({ currentStateOnly }) =>
            runVaultBackup({
              store,
              db: db!,
              driveSubject: driveSubject!,
              drivePseudonym,
              devicePubkey: devicePubkey!,
              driveKey: key.driveKey,
              driveKeyEpoch: key.keyEpoch,
              refreshDriveKey: () => refreshKey(drivePseudonym),
              forceCheckpoint: true,
              currentStateOnly,
            }),
        });
        notifyVaultChanged(driveSubject!);
        await refresh();

        return result;
      });
    },
    [
      run,
      status,
      ensureKey,
      refreshKey,
      db,
      driveSubject,
      devicePubkey,
      refresh,
      store,
    ],
  );

  const restore = useCallback(
    async (snapshotId?: string) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const key = await ensureKey(status.enrollment.drive_pseudonym);
        setRestoreProgress(0);

        try {
          if (snapshotId) {
            const clientDb = store?.getClientDb();

            if (!store || !driveSubject || !clientDb || !keys?.openScratchDb) {
              throw new Error(
                'Restoring a snapshot is not available on this device yet.',
              );
            }

            return await restoreDriveToSnapshot({
              store,
              db: db!,
              drive: driveSubject,
              drivePseudonym: status.enrollment.drive_pseudonym,
              devicePubkey: devicePubkey!,
              driveKey: key.driveKey,
              keyEpoch: key.keyEpoch,
              snapshotId,
              openScratchDb: keys.openScratchDb,
              listDriveSubjects: drive => clientDb.getDriveSubjects(drive),
              onProgress: setRestoreProgress,
            });
          }

          const outcome = await restoreDrive({
            db: db!,
            driveSubject: driveSubject ?? undefined,
            drivePseudonym: status.enrollment.drive_pseudonym,
            // This device's lane, so the import can record which *other* lanes it
            // now provably holds. That is what lets a checkpoint published from
            // here later claim coverage for them — the only way a lane belonging
            // to a device that is gone ever becomes prunable.
            devicePubkey: devicePubkey!,
            driveKey: key.driveKey,
            // The epoch the key was sealed under; restoreDrive's default of 1 is
            // wrong after a re-key and the import then fails to open anything.
            keyEpoch: key.keyEpoch,
            onProgress: (done, total) =>
              setRestoreProgress(total === 0 ? 1 : done / total),
          });

          if (driveSubject) {
            await assertRestoredDriveReadable(
              db!,
              store?.normalizeSubject(driveSubject) ?? driveSubject,
              outcome,
              driveReadable,
            );
          }

          return outcome;
        } finally {
          setRestoreProgress(null);
        }
      });
    },
    [
      run,
      status,
      ensureKey,
      db,
      devicePubkey,
      store,
      driveSubject,
      keys,
      driveReadable,
    ],
  );

  const downloadBackup = useCallback(async () => {
    if (status.state !== 'on') return null;

    const drivePseudonym = status.enrollment.drive_pseudonym;
    // Asked first: the browser allows the save dialog only straight after the
    // click, and the downloads below can take a while.
    let target;

    try {
      target = await pickVaultFileTarget(suggestedFileName(drivePseudonym));
    } catch (e) {
      setError((e as Error).message);

      return null;
    }

    if (!target) return 'cancelled' as const;

    const chosen = target;

    return run(async () => {
      setRestoreProgress(0);

      try {
        const build = await fetchVaultBackupFile(
          drivePseudonym,
          (done, total) => setRestoreProgress(total === 0 ? 1 : done / total),
        );

        if (!build) return 'empty' as const;

        await chosen.save(build);

        return 'saved' as const;
      } finally {
        setRestoreProgress(null);
      }
    });
  }, [run, status]);

  const restoreFromFile = useCallback(
    async (file: File) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const drivePseudonym = status.enrollment.drive_pseudonym;
        const key = await ensureKey(drivePseudonym);
        setRestoreProgress(0);

        try {
          return await restoreDriveFromFile({
            file,
            db: db!,
            drivePseudonym,
            devicePubkey: devicePubkey!,
            driveKey: key.driveKey,
            keyEpoch: key.keyEpoch,
            onProgress: (done, total) =>
              setRestoreProgress(total === 0 ? 1 : done / total),
          });
        } finally {
          setRestoreProgress(null);
        }
      });
    },
    [run, status, ensureKey, db, devicePubkey],
  );

  const cancelFileRecovery = useCallback(() => {
    fileRecovery.current?.abort();
    fileRecovery.current = null;
    setFileRecoveryProgress(null);
    setFileRecoveryError('File recovery cancelled.');
  }, []);

  const recoverMissingFiles = useCallback(async () => {
    if (
      !canRecoverFiles ||
      busy ||
      fileRecovery.current ||
      !db ||
      !driveSubject ||
      !agentSubject ||
      !tryPeers ||
      status.state !== 'on' ||
      status.enrollment.drive_subject !== driveSubject
    )
      return null;

    const controller = new AbortController();
    const { signal } = controller;
    const generation = scopeGeneration.current;
    const capturedDb = store?.getClientDb() === db;
    const active = () =>
      fileRecovery.current === controller &&
      scopeGeneration.current === generation &&
      !signal.aborted;

    const assertCurrent = () => {
      signal.throwIfAborted();

      if (
        !active() ||
        (store &&
          (store.getAgent()?.subject !== agentSubject ||
            store.getDrive() !== driveSubject ||
            (capturedDb && store.getClientDb() !== db)))
      ) {
        controller.abort();
        signal.throwIfAborted();
      }
    };

    const stop = () => controller.abort();
    const offAgent = store?.on(StoreEvents.AgentChanged, stop);
    const offDrive = store?.on(StoreEvents.DriveChanged, stop);
    window.addEventListener('pagehide', stop);
    fileRecovery.current = controller;
    setFileRecoveryError(null);
    setFileRecoveryResult(null);
    setFileRecoveryProgress({ stage: 'scanning', done: 0, total: 0 });

    try {
      assertCurrent();
      const account = await getManagedAccount({ fresh: true });
      assertCurrent();
      if (!account)
        throw new Error('Sign in to recover files from Cloud Vault.');

      const throwIfStale = async () => {
        assertCurrent();
        const currentAccount = await getManagedAccount();
        assertCurrent();

        if (currentAccount?.email !== account.email) {
          controller.abort();
          signal.throwIfAborted();
        }
      };

      const key = await ensureKey(status.enrollment.drive_pseudonym);
      await throwIfStale();
      const result = await repairDriveFiles({
        db,
        driveSubject,
        drivePseudonym: status.enrollment.drive_pseudonym,
        driveKey: key.driveKey,
        keyEpoch: key.keyEpoch,
        signal,
        throwIfStale,
        tryPeers,
        onProgress: progress => {
          assertCurrent();
          setFileRecoveryProgress(progress);
        },
      });
      assertCurrent();
      setFileRecoveryResult(result);
      setFileRecoveryError(result.error ?? null);
      if (result.repaired > 0) store?.retryFileContentRecovery();

      return result;
    } catch (cause) {
      if (active())
        setFileRecoveryError(
          cause instanceof Error ? cause.message : String(cause),
        );

      return null;
    } finally {
      offAgent?.();
      offDrive?.();
      window.removeEventListener('pagehide', stop);

      if (fileRecovery.current === controller) {
        fileRecovery.current = null;
        setFileRecoveryProgress(null);
      }
    }
  }, [
    agentSubject,
    busy,
    canRecoverFiles,
    db,
    driveSubject,
    ensureKey,
    status,
    store,
    tryPeers,
  ]);

  return {
    status,
    busy: busy || fileRecoveryProgress !== null,
    error,
    devicePubkey,
    downloadBackup,
    restoreFromFile,
    enable,
    disable,
    backupNow,
    compact,
    restore,
    restoreProgress,
    canRecoverFiles,
    recoverMissingFiles,
    cancelFileRecovery,
    fileRecoveryProgress,
    fileRecoveryResult,
    fileRecoveryError,
    refresh,
  };
}
