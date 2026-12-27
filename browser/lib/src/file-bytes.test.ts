import { blake3 } from '@noble/hashes/blake3.js';
import { describe, expect, it } from 'vitest';
import { localFileBytes } from './file-bytes.js';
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
