import type { ClientDbWorker } from './client-db.js';
import { blobHashHex, isBlobSubject } from './subject.js';

/** One drive inventory entry: a subject and its version vector (peer id →
 *  counter), as the server's `RBSR_ITEMS` answer lists them. */
export type DriveItem = { subject: string; vv: Record<string, number> };

/** Whether the local version vector holds every op the server's has. A
 *  malformed server counter counts as not held, so it is never vouched for. */
function holds(
  local: Record<string, number> | undefined,
  remote: Record<string, number>,
): boolean {
  return (
    !!local &&
    Object.entries(remote).every(
      ([peer, counter]) =>
        Number.isSafeInteger(counter) &&
        counter >= 0 &&
        (local[peer] ?? 0) >= counter,
    )
  );
}

/** The inventory subjects this device lacks, or holds an older version of.
 *  `makeDriveLocal` downloads these before it verifies the copy: a drive opened
 *  on a new device is filled in as it is browsed, so most of it is not here
 *  yet, and refusing on that ("not fully stored") gave the person nothing to
 *  act on. */
export function missingDriveSubjects(
  local: Record<string, Record<string, number>>,
  remote: DriveItem[],
): string[] {
  return remote
    .filter(item => !holds(local[item.subject], item.vv))
    .map(item => item.subject);
}

/** Verify every readable remote resource and its content-addressed attachment.
 * A root snapshot or matching resource count is not proof of a complete copy. */
export async function verifyLocalDriveCopy(
  db: ClientDbWorker,
  drive: string,
  remote: DriveItem[],
): Promise<void> {
  if (!remote.some(item => item.subject === drive))
    throw new Error('The server did not provide a complete drive inventory.');
  await db.flush();
  const local = await db.getVersionVectorsForDrive(drive);

  for (const item of remote) {
    if (!holds(local[item.subject], item.vv))
      throw new Error(
        'Some resources are not fully stored on this device yet. Keep the server connected and retry after syncing.',
      );
    const { jsonAd, snapshot } = await db.getResourceWithSnapshot(item.subject);
    if (!jsonAd || !snapshot?.length)
      throw new Error(
        'A resource is missing its local history. Keep the server connected.',
      );
    const blob = JSON.parse(jsonAd)['https://atomicdata.dev/properties/blob'];
    if (blob === undefined || blob === null) continue;
    if (typeof blob !== 'string' || !isBlobSubject(blob))
      throw new Error(
        'An attachment is not stored as a portable blob. Keep the server connected.',
      );
    const hashHex = blobHashHex(blob);
    if (!hashHex || !/^[0-9a-f]{64}$/i.test(hashHex))
      throw new Error(
        'An attachment is not stored as a portable blob. Keep the server connected.',
      );
    const hash = Uint8Array.from(hashHex.match(/../g)!, part =>
      parseInt(part, 16),
    );
    const bytes = await db.getBlob(hash);
    if (!bytes)
      throw new Error(
        'An attachment is missing on this device. Open it to download it, then retry.',
      );
    const actual = await db.blake3Hash(bytes);
    if (
      actual.length !== hash.length ||
      actual.some((byte, index) => byte !== hash[index])
    )
      throw new Error(
        'An attachment could not be verified. Keep the server connected.',
      );
  }
}
