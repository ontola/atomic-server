// @wc-ignore-file
import type { VaultBlobDb } from './vault';

/**
 * Files by the hash of all their bytes, each with the blobs it is cut into.
 * None: the whole is one blob. The same as `FileChunks` in
 * `lib/src/vault/sync.rs`.
 *
 * The desktop app's virtual drive cuts a large file into chunks, and then the
 * whole is normally stored nowhere under its own hash. The vault holds each
 * chunk as a file of its own, so what is counted for a person is this list,
 * never the blobs.
 */
export type VaultFiles = Map<string, string[]>;

/** The files the drive's File resources reference. */
export async function driveFiles(
  db: Partial<VaultBlobDb>,
  driveSubject: string,
): Promise<VaultFiles> {
  const hashes = (await db.vaultFileHashes?.(driveSubject)) ?? [];
  const chunks = await db.vaultFileChunks?.(driveSubject);

  return new Map(
    hashes.map(hash => [hash.toLowerCase(), chunks?.get(hash) ?? []]),
  );
}

/** Add a file, or another resource with the same bytes. */
export function addFile(
  files: VaultFiles,
  hash: string,
  chunks: string[],
): void {
  const known = files.get(hash);

  // A resource without chunks can only be read from the whole.
  files.set(
    hash,
    known && (known.length === 0 || chunks.length === 0)
      ? []
      : [...new Set([...(known ?? []), ...chunks])],
  );
}

/**
 * Those of `files` whose bytes are not all on this device, each with the
 * chunks that are not. A file in chunks may also be here as a whole.
 */
export async function filesNotHere(
  db: Partial<VaultBlobDb>,
  files: VaultFiles,
): Promise<VaultFiles> {
  const missing: VaultFiles = new Map();
  if (!db.vaultBlobPresent) return missing;

  for (const [hash, chunks] of files) {
    if (await db.vaultBlobPresent(hash)) continue;

    const absent: string[] = [];

    for (const chunk of chunks) {
      if (!(await db.vaultBlobPresent(chunk))) absent.push(chunk);
    }

    if (chunks.length === 0 || absent.length > 0) missing.set(hash, absent);
  }

  return missing;
}

/** Every blob that helps to complete one of `missing`: a whole or a chunk. */
export function blobsOf(missing: VaultFiles): Set<string> {
  return new Set([...missing].flat(2));
}

/**
 * `blob` is here now. Takes the files it completes out of `missing` and
 * returns how many.
 */
export function blobArrived(missing: VaultFiles, blob: string): number {
  const before = missing.size;

  for (const [hash, absent] of missing) {
    const left = absent.filter(chunk => chunk !== blob);

    if (hash === blob || (absent.length > 0 && left.length === 0))
      missing.delete(hash);
    else if (left.length < absent.length) missing.set(hash, left);
  }

  return before - missing.size;
}
