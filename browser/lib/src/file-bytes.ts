import type { StoreDatabase } from './client-db.native.js';
import { blobHashHex } from './subject.js';
import { bytesToHex, hexToBytes } from './value.js';

function hashOf(ref: unknown): string | undefined {
  const hash = typeof ref === 'string' ? blobHashHex(ref) : undefined;

  return hash && /^[0-9a-f]{64}$/i.test(hash) ? hash.toLowerCase() : undefined;
}

/** The hashes of a File's `chunks`, in order. Undefined when it is not in
 *  chunks, or when one of them is no blob reference. */
export function chunkHashes(chunks: unknown): string[] | undefined {
  if (!Array.isArray(chunks) || chunks.length === 0) return undefined;

  const hashes = chunks.map(hashOf);

  return hashes.every(hash => hash !== undefined) ? hashes : undefined;
}

/**
 * The bytes of a File that are on this device, from its `blob` and `chunks`
 * values. Undefined when they are not all here.
 *
 * The desktop app's virtual drive stores a large file in chunks, and then
 * nothing is stored under the hash in `blob`, which is that of the whole. The
 * joined chunks are only returned when they have that hash.
 */
export async function localFileBytes(
  db: Pick<StoreDatabase, 'getBlob' | 'blake3Hash'> | undefined,
  blob: unknown,
  chunks: unknown,
): Promise<Uint8Array | undefined> {
  const whole = hashOf(blob);
  if (!db || !whole) return undefined;

  const stored = await db.getBlob(hexToBytes(whole));
  if (stored) return stored;

  const parts: Uint8Array[] = [];

  for (const hash of chunkHashes(chunks) ?? []) {
    const part = await db.getBlob(hexToBytes(hash));
    if (!part) return undefined;
    parts.push(part);
  }

  if (parts.length === 0) return undefined;

  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;

  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }

  return bytesToHex(await db.blake3Hash(bytes)) === whole ? bytes : undefined;
}

/** The blobs of a File that a copy of it needs: its chunks when it is stored
 *  in those, and otherwise the whole. A backup can bring a file in chunks back
 *  as one blob; when that is here, it is the whole. */
export async function fileBlobHashes(
  db: Pick<StoreDatabase, 'getBlob'>,
  blob: unknown,
  chunks: unknown,
): Promise<string[]> {
  const whole = hashOf(blob);
  if (!whole) return [];

  const parts = chunkHashes(chunks);
  if (!parts || (await db.getBlob(hexToBytes(whole)))) return [whole];

  return [...new Set(parts)];
}

/** Chunks of one file that are fetched together. */
const CHUNKS_AT_ONCE = 8;

/**
 * Fetch the bytes of a File that are not on this device. A file in chunks is
 * fetched chunk by chunk, a few at a time, so only those are in memory. When
 * that brings nothing the other side may have it as one blob, so that is tried
 * once instead of waiting for every other chunk. Resolves to whether all of it
 * is here.
 */
export async function fetchFileBlobs(
  db: Pick<StoreDatabase, 'getBlob'>,
  blob: unknown,
  chunks: unknown,
  fetch: (hashes: Uint8Array[]) => Promise<void>,
): Promise<boolean> {
  const has = async (hash: string) => !!(await db.getBlob(hexToBytes(hash)));

  const deliver = async (hashes: string[]) => {
    if (hashes.length === 0) return true;
    await fetch(hashes.map(hexToBytes));

    for (const hash of hashes) if (await has(hash)) return true;

    return false;
  };

  const hashes = await fileBlobHashes(db, blob, chunks);
  let missing: string[] = [];
  let complete = true;

  for (const [i, hash] of hashes.entries()) {
    if (!(await has(hash))) missing.push(hash);

    if (missing.length < CHUNKS_AT_ONCE && i < hashes.length - 1) continue;

    if (!(await deliver(missing))) {
      const whole = hashOf(blob)!;

      return hashes[0] !== whole && (await deliver([whole]));
    }

    for (const asked of missing) complete &&= await has(asked);
    missing = [];
  }

  return complete;
}
