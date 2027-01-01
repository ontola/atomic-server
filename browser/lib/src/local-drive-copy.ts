import type { StoreDatabase } from './client-db.native.js';
import { chunkHashes, fetchFileBlobs, fileBlobHashes } from './file-bytes.js';
import { blobHashHex, isBlobSubject } from './subject.js';
import { BLOB, CHUNKS } from './urls.js';
import { bytesToHex, hexToBytes } from './value.js';

/** One drive inventory entry: a subject and its version vector (peer id →
 *  counter), as the server's `RBSR_ITEMS` answer lists them. */
export type DriveItem = { subject: string; vv: Record<string, number> };

/** What this device lacks of a drive the server holds. Both are things it can
 *  download: the server listed them, and has them (or says it does). */
export type LocalDriveCopyGaps = {
  /** Subjects held here not at all, at an older version, or without their
   *  history. */
  behind: string[];
  /** Attachments the resources point at that are not (completely) here, by the
   *  BLAKE3 hash of the whole. */
  missingFiles: Map<string, Attachment>;
};

/** How {@link completeLocalDriveCopy} downloads what is missing. Each only has
 *  to try: what arrived is checked again afterwards. */
export type LocalDriveCopyFetchers = {
  resources(subjects: string[]): Promise<void>;
  blobs(hashes: Uint8Array[]): Promise<void>;
};

const NOT_PORTABLE =
  'An attachment is not stored as a portable blob. Keep the server connected.';

/** The File values that name its bytes. */
type Attachment = { blob: string; chunks: unknown };

function attachmentOf(jsonAd: string): Attachment | undefined {
  const file = JSON.parse(jsonAd);
  const blob = file[BLOB];
  if (blob === undefined || blob === null) return;
  if (typeof blob !== 'string' || !isBlobSubject(blob))
    throw new Error(NOT_PORTABLE);
  const hash = blobHashHex(blob);
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) throw new Error(NOT_PORTABLE);

  return { blob, chunks: file[CHUNKS] };
}

/** The blobs an upload or a refusal must preserve: of a file in chunks, those.
 * The document's version vector covers the file reference, never its bytes. */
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
      const file = attachmentOf(jsonAd);
      if (!file) continue;
      const blobs = await fileBlobHashes(db, file.blob, file.chunks);
      for (const hash of blobs) hashes.add(hash);
    }
  }

  return [...hashes].map(hexToBytes);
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
  const gaps: LocalDriveCopyGaps = { behind: [], missingFiles: new Map() };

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

    const file = attachmentOf(jsonAd);
    if (!file) continue;

    for (const hash of await fileBlobHashes(db, file.blob, file.chunks)) {
      const bytes = await db.getBlob(hexToBytes(hash));

      if (!bytes) {
        gaps.missingFiles.set(blobHashHex(file.blob)!.toLowerCase(), file);
        break;
      }

      if (bytesToHex(await db.blake3Hash(bytes)) !== hash)
        throw new Error(
          'An attachment could not be verified. Keep the server connected.',
        );
    }
  }

  return gaps;
}

function failOnGaps(gaps: LocalDriveCopyGaps): void {
  if (gaps.behind.length > 0)
    throw new Error(
      `This device could not download ${gaps.behind.length} item(s) of this drive from the server, so it cannot keep the drive on its own yet. Check the connection and try again.`,
    );

  if (gaps.missingFiles.size > 0)
    throw new Error(
      `This device could not download ${gaps.missingFiles.size} file(s) of this drive from the server, so it cannot keep the drive on its own yet. Check the connection and try again. If it keeps failing, the server no longer has those files: remove or upload them again.`,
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
  if (gaps.behind.length === 0 && gaps.missingFiles.size > 0) {
    const files = [...gaps.missingFiles];
    const inChunks = files.filter(([, file]) => chunkHashes(file.chunks));
    const whole = files.filter(([, file]) => !chunkHashes(file.chunks));
    if (whole.length > 0)
      await fetchers.blobs(whole.map(([hash]) => hexToBytes(hash)));
    for (const [, { blob, chunks }] of inChunks)
      await fetchFileBlobs(db, blob, chunks, fetchers.blobs);
    gaps = await inspectLocalDriveCopy(db, drive, remote);
  }

  failOnGaps(gaps);
}
