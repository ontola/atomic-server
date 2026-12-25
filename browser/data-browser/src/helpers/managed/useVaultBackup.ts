import { canonicalizeScheme } from '@tomic/lib';
import type { Store } from '@tomic/react';
import { getManagedAccount } from './session';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  agentVaultProof,
  compactVaultBackup,
  type CompactResult,
  disableVault,
  getVaultBackupProblem,
  getVaultDriveSummary,
  getVaultState,
  findVaultEnrollment,
  onVaultBackupProblemChanged,
  listVaultDrives,
  recoverDriveKey,
  restoreDrive,
  mergeImportedIntoStore,
  runVaultBackup,
  setUpVaultForDrive,
  VaultSessionEndedError,
  type DriveKeyHandle,
  type RestoreOutcome,
  type VaultBackupProblem,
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
import {
  missingDriveFiles,
  repairDriveFiles,
  type FileRepairOutcome,
} from './vaultFileRepair';
import { restoreDriveToSnapshot } from './vaultRestore';
import {
  followRestoredFiles,
  isFetchingVaultFiles,
  noteVaultBackup,
  onVaultChanged,
  setVaultOptOut,
} from './vaultAutoBackup';
import { fetchPinnedReleases } from './vaultReleases';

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
  /**
   * Why the last backup pass from this device stored nothing. Null when it
   * went through, and before the first pass of this session.
   */
  problem: VaultBackupProblem | null;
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
   *
   * Joins a restore of this drive that is already running. Waits for the files
   * too (`outcome.blobs`), unless `filesInBackground`: then it resolves when the
   * documents are in, the files follow by themselves, and a message says what
   * could not be restored.
   */
  restore: (
    snapshotId?: string,
    options?: { filesInBackground?: boolean },
  ) => Promise<RestoreOutcome | null>;
  /**
   * Save the sealed backup to this device as one `.atomic-vault` file. Resolves
   * to `'saved'`, `'cancelled'` (no location chosen), `'empty'` (nothing is
   * backed up yet) or null on failure (`error` says why).
   */
  downloadBackup: () => Promise<'saved' | 'cancelled' | 'empty' | null>;
  /** Restore from such a file. Nothing is uploaded. */
  restoreFromFile: (file: File) => Promise<RestoreOutcome | null>;
  /**
   * Files of this drive whose contents are not on this device, when nothing but
   * the vault is known to have them. A drive on a server is not counted: there
   * the server has the files, and this device fetches one when it is opened.
   * Neither are files that are still coming in after a restore.
   */
  missingFiles: number;
  /** Get those contents back from the vault. Changes nothing else. */
  repairFiles: () => Promise<FileRepairOutcome | null>;
  /** 0–1 while a restore is downloading, otherwise null. */
  restoreProgress: number | null;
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
}): string[] {
  return [
    !inputs.db && 'no local database',
    !inputs.keys && 'the encryption keys did not load',
    !inputs.driveSubject && 'no drive is open',
    !(inputs.agentSubject && inputs.signer) && 'not signed in',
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
  getDisplayMetadata,
  store,
  driveReadable,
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
  getDisplayMetadata?: () => Promise<{ name?: string; emoji?: string }>;
}): UseVaultBackup {
  const scope = useMemo(
    () => ({ driveSubject, agentSubject, signer }),
    [driveSubject, agentSubject, signer],
  );
  // Cleared to a fresh object on unmount, so no stale action matches it.
  const activeScope = useRef<object>(scope);
  const refreshId = useRef(0);
  useLayoutEffect(() => {
    activeScope.current = scope;

    return () => {
      refreshId.current++;
      activeScope.current = {};
    };
  }, [scope]);
  const [report, setReport] = useState<{
    scope: object;
    status: VaultStatus;
  }>();
  const status: VaultStatus =
    report?.scope === scope ? report.status : { state: 'loading' };

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreProgress, setRestoreProgress] = useState<number | null>(null);
  const problem = useSyncExternalStore(
    onVaultBackupProblemChanged,
    () => getVaultBackupProblem(driveSubject) ?? null,
    () => null,
  );

  // Kept in a ref rather than state: it is not rendered, and putting a key in
  // state would put it in React DevTools for anyone with the page open.
  const driveKey = useRef<
    (DriveKeyHandle & { scope: object; pseudonym: string }) | null
  >(null);

  const ready = Boolean(
    db && keys && driveSubject && agentSubject && signer && proofMessage,
  );

  const missing = describeMissingVaultInputs({
    db,
    keys,
    driveSubject,
    agentSubject,
    signer,
  });

  const refresh = useCallback(async () => {
    if (!driveSubject || activeScope.current !== scope) return;
    const request = ++refreshId.current;

    const setStatus = (nextStatus: VaultStatus) => {
      if (request === refreshId.current && activeScope.current === scope) {
        setReport({ scope, status: nextStatus });
      }
    };

    try {
      if (!(await getManagedAccount())) {
        setStatus({ state: 'off' });

        return;
      }

      const drives = await listVaultDrives();
      const enrollment = findVaultEnrollment(drives, driveSubject);

      if (!enrollment) {
        // A failed check for a shared backup must not look like a confirmed
        // absence. Let the unavailable state below report it.
        const summary = await getVaultDriveSummary(driveSubject);

        setStatus(
          summary.enabled && !summary.is_yours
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

      setStatus({
        state: 'on',
        enrollment,
        details: await getVaultState(enrollment.drive_pseudonym),
      });
    } catch (e) {
      // Not signed in, no portal configured, offline. All of these mean "we
      // cannot say", which is different from "backup is off" — showing an
      // enable button here would produce a confusing failure on click.
      setStatus({ state: 'unavailable', reason: (e as Error).message });
    }
  }, [driveSubject, scope]);

  // The automatic path (sign-in, the boot watcher) may enrol this drive after
  // the first read came back "off"; re-read when it says so.
  useEffect(
    () =>
      onVaultChanged(changed => {
        if (
          driveSubject &&
          canonicalizeScheme(changed) === canonicalizeScheme(driveSubject)
        )
          void refresh();
      }),
    [driveSubject, refresh],
  );

  useEffect(() => {
    if (ready) {
      void refresh();

      return;
    }

    setReport({ scope, status: { state: 'loading' } });

    // Stop calling it "loading" once it plainly is not. Everything `ready`
    // waits on either arrives within a second or two or never does, and
    // "loading" forever is indistinguishable from a feature that does not
    // exist — which is how the panel came to be invisible on a device with a
    // perfectly good local drive.
    const timer = setTimeout(() => {
      setReport({
        scope,
        status: {
          state: 'unavailable',
          reason: `Cloud Vault is not available here: ${missing.join(', ')}.`,
        },
      });
    }, READINESS_GRACE_MS);

    return () => clearTimeout(timer);
    // `missing` is derived from the same inputs as `ready`; listing it would
    // reset the timer on every render for no gain.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, refresh, scope]);

  /** Make sure we hold the drive key, fetching and unwrapping if needed. */
  const ensureKey = useCallback(
    async (
      drivePseudonym: string,
      keyEpoch?: number,
    ): Promise<DriveKeyHandle> => {
      const current = driveKey.current;

      if (
        current?.scope === scope &&
        current.pseudonym === drivePseudonym &&
        current.keyEpoch === keyEpoch
      ) {
        return current;
      }

      const recovered = await recoverDriveKey({
        keys: keys!,
        drivePseudonym,
        agentSecret: await agentVaultProof(signer!, proofMessage!),
      });
      driveKey.current = { ...recovered, scope, pseudonym: drivePseudonym };

      return recovered;
    },
    [keys, signer, proofMessage, scope],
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
      if (activeScope.current !== scope) return null;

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
    [scope],
  );

  /** One backup pass from here, reported like an automatic one. */
  const backUp = useCallback(
    async (
      drivePseudonym: string,
      key: DriveKeyHandle,
      checkpoint?: { forceCheckpoint: true; currentStateOnly?: boolean },
    ) => {
      const outcome = await runVaultBackup({
        db: db!,
        driveSubject: driveSubject!,
        drivePseudonym,
        driveKey: key.driveKey,
        driveKeyEpoch: key.keyEpoch,
        beforeExport: async signal => {
          if (store) await fetchPinnedReleases(store, driveSubject!, signal);
        },
        refreshDriveKey: () => refreshKey(drivePseudonym),
        ...checkpoint,
      });
      noteVaultBackup(driveSubject!, outcome);

      return outcome;
    },
    [db, driveSubject, store, refreshKey],
  );

  const enable = useCallback(async () => {
    await run(async () => {
      const {
        enrollment,
        driveKey: key,
        keyEpoch,
      } = await setUpVaultForDrive({
        explicit: true,
        metadata: await getDisplayMetadata?.(),
        keys: keys!,
        driveSubject: driveSubject!,
        agentSubject: agentSubject!,
        agentSecret: await agentVaultProof(signer!, proofMessage!),
      });
      driveKey.current = {
        driveKey: key,
        keyEpoch,
        scope,
        pseudonym: enrollment.drive_pseudonym,
      };
      // Turning it on by hand lifts an earlier opt-out, so automatic backups
      // resume as well.
      setVaultOptOut(driveSubject!, false, agentSubject!);
      // First backup immediately, so enabling produces something restorable
      // rather than an empty vault waiting on a tick the user cannot see.
      await backUp(enrollment.drive_pseudonym, { driveKey: key, keyEpoch });
      await refresh();
    });
  }, [
    getDisplayMetadata,
    scope,
    run,
    backUp,
    keys,
    driveSubject,
    agentSubject,
    signer,
    proofMessage,
    refresh,
  ]);

  const disable = useCallback(async () => {
    if (status.state !== 'on') return;

    await run(async () => {
      await disableVault(status.enrollment.drive_pseudonym);
      driveKey.current = null;
      // Backup is on for everyone by default; switching it off here must not
      // be undone by the next sign-in (see vaultAutoBackup.ts).
      setVaultOptOut(driveSubject!, true, agentSubject!);
      await refresh();
    });
  }, [run, status, driveSubject, agentSubject, refresh]);

  const backupNow = useCallback(async () => {
    if (status.state !== 'on') return;

    await run(async () => {
      const key = await ensureKey(
        status.enrollment.drive_pseudonym,
        status.enrollment.key_epoch ?? 1,
      );
      await backUp(status.enrollment.drive_pseudonym, key);
      await refresh();
    });
  }, [run, status, ensureKey, backUp, refresh]);

  const compact = useCallback(
    async (includeUndoWindow: boolean) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const drivePseudonym = status.enrollment.drive_pseudonym;
        const key = await ensureKey(
          drivePseudonym,
          status.enrollment.key_epoch ?? 1,
        );
        const result = await compactVaultBackup({
          drivePseudonym,
          includeUndoWindow,
          runBackup: ({ currentStateOnly }) =>
            backUp(drivePseudonym, key, {
              forceCheckpoint: true,
              currentStateOnly,
            }),
        });
        await refresh();

        return result;
      });
    },
    [run, status, ensureKey, backUp, refresh],
  );

  const restore = useCallback(
    async (
      snapshotId?: string,
      { filesInBackground }: { filesInBackground?: boolean } = {},
    ) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const key = await ensureKey(
          status.enrollment.drive_pseudonym,
          status.enrollment.key_epoch ?? 1,
        );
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
              driveKey: key.driveKey,
              keyEpoch: key.keyEpoch,
              snapshotId,
              openScratchDb: keys.openScratchDb,
              sealReleases: keys.vaultSealReleases,
              listDriveSubjects: drive => clientDb.getDriveSubjects(drive),
              onProgress: setRestoreProgress,
            });
          }

          const outcome = await restoreDrive({
            db: db!,
            driveSubject: driveSubject ?? undefined,
            drivePseudonym: status.enrollment.drive_pseudonym,
            driveKey: key.driveKey,
            // The epoch the key was sealed under; restoreDrive's default of 1 is
            // wrong after a re-key and the import then fails to open anything.
            keyEpoch: key.keyEpoch,
            onProgress: (done, total) =>
              setRestoreProgress(total === 0 ? 1 : done / total),
            // Without it this call would keep a restore it joined going after
            // the identity it was started for is gone.
            beforeImport: () => {
              if (store && store.getAgent()?.subject !== agentSubject)
                throw new VaultSessionEndedError();
            },
            filesInBackground,
          });

          // The import wrote the local database directly. Merge it into the
          // copies this tab has open, as the pull does, or their next save
          // puts the older document back over what was restored.
          if (store) await mergeImportedIntoStore(store, outcome);

          if (driveSubject) {
            await assertRestoredDriveReadable(
              db!,
              store?.normalizeSubject(driveSubject) ?? driveSubject,
              outcome,
              driveReadable,
            );
            followRestoredFiles(
              driveSubject,
              agentSubject ?? undefined,
              outcome.files,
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
      store,
      driveSubject,
      agentSubject,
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

  const [missingFiles, setMissingFiles] = useState<{
    scope: object;
    count: number;
  }>();
  const countMissingFiles = useCallback(async () => {
    // Only a browser's store knows the drive as one no server hosts. Without a
    // ClientDb this is the app's own node, which holds the drive itself.
    const local =
      !store?.getClientDb() || store.isUnhostedDrive(driveSubject ?? '');
    const count =
      db &&
      driveSubject &&
      local &&
      !isFetchingVaultFiles(driveSubject, agentSubject ?? undefined)
        ? (await missingDriveFiles(db, driveSubject)).length
        : 0;

    if (activeScope.current === scope) setMissingFiles({ scope, count });
  }, [db, driveSubject, agentSubject, store, scope]);

  // On every read of the status, not only the first: a pull that brought in a
  // file without its contents ends in one.
  const details = status.state === 'on' ? status.details : undefined;
  useEffect(() => {
    if (details?.confirmed_objects) {
      countMissingFiles().catch(e =>
        console.warn('[cloud-vault] could not check the files', e),
      );
    }
  }, [details, countMissingFiles]);

  // Leaving the screen or the drive stops a repair; what came back stays.
  const repairing = useRef<AbortController>(undefined);
  useEffect(() => () => repairing.current?.abort(), [scope]);

  const repairFiles = useCallback(async () => {
    if (status.state !== 'on') return null;

    return run(async () => {
      const drivePseudonym = status.enrollment.drive_pseudonym;
      const key = await ensureKey(
        drivePseudonym,
        status.enrollment.key_epoch ?? 1,
      );
      const { signal } = (repairing.current = new AbortController());
      setRestoreProgress(0);

      try {
        return await repairDriveFiles({
          db: db!,
          driveSubject: driveSubject!,
          drivePseudonym,
          driveKey: key.driveKey,
          keyEpoch: key.keyEpoch,
          signal,
          onProgress: (done, total) =>
            setRestoreProgress(total === 0 ? 1 : done / total),
        });
      } catch (e) {
        // Stopped by leaving: nothing to report on the screen that follows.
        if (signal.aborted) return null;

        throw e;
      } finally {
        setRestoreProgress(null);
        await countMissingFiles();
      }
    });
  }, [run, status, ensureKey, db, driveSubject, countMissingFiles]);

  const restoreFromFile = useCallback(
    async (file: File) => {
      if (status.state !== 'on') return null;

      return run(async () => {
        const drivePseudonym = status.enrollment.drive_pseudonym;
        const key = await ensureKey(
          drivePseudonym,
          status.enrollment.key_epoch ?? 1,
        );
        setRestoreProgress(0);

        try {
          const outcome = await restoreDriveFromFile({
            file,
            db: db!,
            drivePseudonym,
            driveKey: key.driveKey,
            keyEpoch: key.keyEpoch,
            onProgress: (done, total) =>
              setRestoreProgress(total === 0 ? 1 : done / total),
          });

          if (store) await mergeImportedIntoStore(store, outcome);

          return outcome;
        } finally {
          setRestoreProgress(null);
        }
      });
    },
    [run, status, ensureKey, db, store],
  );

  return {
    status,
    busy,
    error,
    problem,
    downloadBackup,
    restoreFromFile,
    missingFiles: missingFiles?.scope === scope ? missingFiles.count : 0,
    repairFiles,
    enable,
    disable,
    backupNow,
    compact,
    restore,
    restoreProgress,
    refresh,
  };
}
