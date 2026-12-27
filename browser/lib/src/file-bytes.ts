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
