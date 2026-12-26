import type { StoreDatabase } from './client-db.native.js';
import { blobHashHex, isBlobSubject } from './subject.js';

/** One drive inventory entry: a subject and its version vector (peer id →
 *  counter), as the server's `RBSR_ITEMS` answer lists them. */
export type DriveItem = { subject: string; vv: Record<string, number> };

/** What this device lacks of a drive the server holds. Both are things it can
 *  download: the server listed them, and has them (or says it does). */
export type LocalDriveCopyGaps = {
  /** Subjects held here not at all, at an older version, or without their
   *  history. */
  behind: string[];
  /** Attachments (BLAKE3 hashes) the resources point at that are not here. */
  missingBlobs: Uint8Array[];
};

/** How {@link completeLocalDriveCopy} downloads what is missing. Each only has
 *  to try: what arrived is checked again afterwards. */
export type LocalDriveCopyFetchers = {
  resources(subjects: string[]): Promise<void>;
  blobs(hashes: Uint8Array[]): Promise<void>;
};

const NOT_PORTABLE =
  'An attachment is not stored as a portable blob. Keep the server connected.';

function attachmentHash(jsonAd: string): string | undefined {
  const blob = JSON.parse(jsonAd)['https://atomicdata.dev/properties/blob'];
  if (blob === undefined || blob === null) return;
  if (typeof blob !== 'string' || !isBlobSubject(blob))
    throw new Error(NOT_PORTABLE);
  const hash = blobHashHex(blob);
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) throw new Error(NOT_PORTABLE);

  return hash.toLowerCase();
}

/** The local rows an upload or a refusal must preserve. The document's
 * version vector covers the file reference, never its bytes. */
export async function localAttachmentHashes(
  db: StoreDatabase,
  subjects: string[],
): Promise<Uint8Array[]> {
  const hashes = new Set<string>();

  for (let i = 0; i < subjects.length; i += 64) {
    const batch = subjects.slice(i, i + 64);
    const rows =
      batch.length === 1
        ? [await db.getResourceWithSnapshot(batch[0])]
        : await db.getResourcesWithSnapshots(batch);
    if (rows.length !== batch.length)
      throw new Error('The local drive inventory is incomplete.');

    for (const { jsonAd, snapshot } of rows) {
      if (!jsonAd || !snapshot?.length)
        throw new Error(
          'The local copy is incomplete. Your pending changes are still queued.',
        );
      const hash = attachmentHash(jsonAd);
      if (hash) hashes.add(hash);
    }
  }

  return [...hashes].map(hash =>
    Uint8Array.from(hash.match(/../g)!, part => parseInt(part, 16)),
  );
}

/** Compare this device's copy against the server's inventory of `drive`.
 * Throws for what downloading cannot repair (an inventory without the drive,
 * an attachment that is not content-addressed or whose bytes do not match),
 * and lists what it can. */
async function inspectLocalDriveCopy(
  db: StoreDatabase,
  drive: string,
  remote: DriveItem[],
): Promise<LocalDriveCopyGaps> {
  if (!remote.some(item => item.subject === drive))
    throw new Error('The server did not provide a complete drive inventory.');
  await db.flush();
  const local = await db.getVersionVectorsForDrive(drive);
  const gaps: LocalDriveCopyGaps = { behind: [], missingBlobs: [] };
  const seenBlobs = new Set<string>();

  for (const item of remote) {
    if (
      Object.values(item.vv).some(
        counter => !Number.isSafeInteger(counter) || counter < 0,
      )
    )
      throw new Error('The server did not provide a complete drive inventory.');

    const vv = local[item.subject];

    if (
      !vv ||
      Object.entries(item.vv).some(
        ([peer, counter]) => (vv[peer] ?? 0) < counter,
      )
    ) {
      gaps.behind.push(item.subject);
      continue;
    }

    const { jsonAd, snapshot } = await db.getResourceWithSnapshot(item.subject);

    if (!jsonAd || !snapshot?.length) {
      gaps.behind.push(item.subject);
      continue;
    }

    const hashHex = attachmentHash(jsonAd);
    if (!hashHex) continue;
    const hash = Uint8Array.from(hashHex.match(/../g)!, part =>
      parseInt(part, 16),
    );
    const bytes = await db.getBlob(hash);

    if (!bytes) {
      if (!seenBlobs.has(hashHex.toLowerCase())) {
        seenBlobs.add(hashHex.toLowerCase());
        gaps.missingBlobs.push(hash);
      }

      continue;
    }

    const actual = await db.blake3Hash(bytes);
    if (
      actual.length !== hash.length ||
      actual.some((byte, index) => byte !== hash[index])
    )
      throw new Error(
        'An attachment could not be verified. Keep the server connected.',
      );
  }

  return gaps;
}

function failOnGaps(gaps: LocalDriveCopyGaps): void {
  if (gaps.behind.length > 0)
    throw new Error(
      `This device could not download ${gaps.behind.length} item(s) of this drive from the server, so it cannot keep the drive on its own yet. Check the connection and try again.`,
    );

  if (gaps.missingBlobs.length > 0)
    throw new Error(
      `This device could not download ${gaps.missingBlobs.length} file(s) of this drive from the server, so it cannot keep the drive on its own yet. Check the connection and try again. If it keeps failing, the server no longer has those files: remove or upload them again.`,
    );
}

/**
 * Make this device's copy of `drive` cover the server's inventory, then verify
 * every resource and its content-addressed attachment (a root snapshot or a
 * matching resource count is not proof of a complete copy). The inventory names every subject and version the server holds, so what
 * is missing or behind here is downloaded first rather than left to a sync that
 * may never visit it (a drive that is not open is not reconciled). Fails only
 * when, after downloading, the copy still falls short.
 */
export async function completeLocalDriveCopy(
  db: StoreDatabase,
  drive: string,
  remote: DriveItem[],
  fetchers: LocalDriveCopyFetchers,
): Promise<void> {
  let gaps = await inspectLocalDriveCopy(db, drive, remote);

  if (gaps.behind.length > 0) {
    await fetchers.resources(gaps.behind);
    gaps = await inspectLocalDriveCopy(db, drive, remote);
  }

  // After the resources: a pulled file resource names its blob only now.
  if (gaps.behind.length === 0 && gaps.missingBlobs.length > 0) {
    await fetchers.blobs(gaps.missingBlobs);
    gaps = await inspectLocalDriveCopy(db, drive, remote);
  }

  failOnGaps(gaps);
}
