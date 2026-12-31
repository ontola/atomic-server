import { blake3 } from '@noble/hashes/blake3.js';
import { describe, expect, it } from 'vitest';
import {
  fetchFileBlobs,
  fileBlobHashes,
  localFileBytes,
} from './file-bytes.js';
import { bytesToHex } from './value.js';

const hashOf = (bytes: Uint8Array) => bytesToHex(blake3(bytes));

const [one, two, whole] = [[1, 2], [3], [1, 2, 3]].map(b => new Uint8Array(b));
const chunks = [`atomic:blob:${hashOf(one)}`, `did:ad:blob:${hashOf(two)}`];
const blob = `atomic:blob:${hashOf(whole)}`;

const dbWith = (...stored: Uint8Array[]) => {
  const blobs = new Map(stored.map(bytes => [hashOf(bytes), bytes]));

  return {
    getBlob: async (hash: Uint8Array) => blobs.get(bytesToHex(hash)) ?? null,
    blake3Hash: async (bytes: Uint8Array) => blake3(bytes),
  };
};

describe('localFileBytes', () => {
  it('reads a file from its blob', async () => {
    expect(await localFileBytes(dbWith(whole), blob, undefined)).toEqual(whole);
  });

  it('joins the chunks of a file that is stored in those', async () => {
    expect(await localFileBytes(dbWith(one, two), blob, chunks)).toEqual(whole);
    // Brought back as one blob.
    expect(await localFileBytes(dbWith(whole), blob, chunks)).toEqual(whole);
  });

  it('gives nothing for a file that is not all here, or is another one', async () => {
    expect(await localFileBytes(dbWith(one), blob, chunks)).toBeUndefined();
    expect(
      await localFileBytes(dbWith(one, two), blob, chunks.toReversed()),
    ).toBeUndefined();
    expect(
      await localFileBytes(dbWith(one, two), blob, [...chunks, 'nonsense']),
    ).toBeUndefined();
    expect(await localFileBytes(dbWith(), blob, [])).toBeUndefined();
    expect(await localFileBytes(undefined, blob, chunks)).toBeUndefined();
    expect(
      await localFileBytes(dbWith(whole), undefined, chunks),
    ).toBeUndefined();
  });
});

describe('fileBlobHashes', () => {
  it('names the chunks, or the whole when that is what is here', async () => {
    const parts = [hashOf(one), hashOf(two)];
    expect(await fileBlobHashes(dbWith(), blob, chunks)).toEqual(parts);
    expect(await fileBlobHashes(dbWith(whole), blob, chunks)).toEqual([
      hashOf(whole),
    ]);
    expect(await fileBlobHashes(dbWith(), blob, undefined)).toEqual([
      hashOf(whole),
    ]);
    expect(await fileBlobHashes(dbWith(), undefined, chunks)).toEqual([]);
  });
});

describe('fetchFileBlobs', () => {
  const parts = Array.from({ length: 20 }, (_, i) => new Uint8Array([i]));
  const refs = parts.map(part => `atomic:blob:${hashOf(part)}`);
  const all = new Uint8Array(parts.map((_, i) => i));
  const allRef = `atomic:blob:${hashOf(all)}`;

  /** A device with `here`, next to one that has `there`. */
  const devices = (here: Uint8Array[], there: Uint8Array[]) => {
    const blobs = new Map(here.map(bytes => [hashOf(bytes), bytes]));
    const remote = new Map(there.map(bytes => [hashOf(bytes), bytes]));
    const asked: string[][] = [];

    return {
      asked,
      db: {
        getBlob: async (h: Uint8Array) => blobs.get(bytesToHex(h)) ?? null,
      },
      fetch: async (hashes: Uint8Array[]) => {
        asked.push(hashes.map(bytesToHex));

        for (const key of hashes.map(bytesToHex)) {
          const bytes = remote.get(key);
          if (bytes) blobs.set(key, bytes);
        }
      },
    };
  };

  it('fetches only the chunks that are not here, a few at a time', async () => {
    const d = devices(parts.slice(0, 3), parts);
    expect(await fetchFileBlobs(d.db, allRef, refs, d.fetch)).toBe(true);
    expect(d.asked.map(group => group.length)).toEqual([8, 8, 1]);
    expect(d.asked.flat()).toEqual(parts.slice(3).map(hashOf));

    expect(await fetchFileBlobs(d.db, allRef, refs, d.fetch)).toBe(true);
    expect(d.asked).toHaveLength(3);
  });

  it('asks for the whole once when no chunk comes, and says when it fails', async () => {
    const asWhole = devices([], [all]);
    expect(await fetchFileBlobs(asWhole.db, allRef, refs, asWhole.fetch)).toBe(
      true,
    );
    expect(asWhole.asked.map(group => group.length)).toEqual([8, 1]);

    const nothing = devices([], []);
    expect(await fetchFileBlobs(nothing.db, allRef, refs, nothing.fetch)).toBe(
      false,
    );
    expect(nothing.asked).toHaveLength(2);

    const oneLess = devices([], parts.slice(1));
    expect(await fetchFileBlobs(oneLess.db, allRef, refs, oneLess.fetch)).toBe(
      false,
    );
  });

  it('asks for a file that is not in chunks by its own hash', async () => {
    const d = devices([], [all]);
    expect(await fetchFileBlobs(d.db, allRef, undefined, d.fetch)).toBe(true);
    expect(d.asked).toEqual([[hashOf(all)]]);
  });
});
