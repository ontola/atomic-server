import {
  restoreDriveFiles,
  type DriveKeyHandle,
  type VaultCapableDb,
} from './vault';

/** Files of the drive whose contents this device lacks, by BLAKE3 hash. */
export async function missingDriveFiles(
  db: VaultCapableDb,
  driveSubject: string,
): Promise<string[]> {
  if (!db.vaultFileHashes || !db.vaultBlobPresent) return [];

  const missing = new Set<string>();

  for (const hash of await db.vaultFileHashes(driveSubject)) {
    if (!(await db.vaultBlobPresent(hash))) missing.add(hash.toLowerCase());
  }

  return [...missing];
}

export type FileRepairOutcome = {
  recovered: number;
  /** Still missing, counted on this device rather than from what was read. */
  missing: number;
};

/**
 * Get missing file contents back from the vault, for a drive whose resources
 * are fine: an interrupted transfer, or a peer that has the files is gone.
 *
 * Only file contents. No history is imported, so nothing in the drive changes,
 * and the database stores a file only if its BLAKE3 hash is one asked for. One
 * pass over the stored files, one at a time, which ends once everything is
 * found. Safe to run again: what came back is no longer missing. Waits for its
 * turn after files that are already coming in ({@link restoreDriveFiles}), and
 * then fetches only what those left missing.
 */
export async function repairDriveFiles({
  db,
  driveSubject,
  drivePseudonym,
  driveKey,
  keyEpoch,
  signal,
  onProgress,
}: DriveKeyHandle & {
  db: VaultCapableDb;
  driveSubject: string;
  drivePseudonym: string;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}): Promise<FileRepairOutcome> {
  const hashes = await missingDriveFiles(db, driveSubject);

  if (hashes.length > 0) {
    await restoreDriveFiles({
      db,
      driveSubject,
      drivePseudonym,
      driveKey,
      keyEpoch,
      hashes,
      onlyReferenced: true,
      onProgress,
      beforeImport: () => signal?.throwIfAborted(),
    });
    signal?.throwIfAborted();
  }

  let recovered = 0;

  for (const hash of hashes) {
    if (await db.vaultBlobPresent!(hash)) recovered++;
  }

  return {
    recovered,
    missing: (await missingDriveFiles(db, driveSubject)).length,
  };
}
