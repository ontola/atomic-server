import { blake3 } from '@noble/hashes/blake3.js';
import { describe, expect, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import {
  completeLocalDriveCopy,
  localAttachmentHashes,
} from './local-drive-copy.js';
import { bytesToHex } from './value.js';
const drive = 'did:ad:drive';
const inventory = [{ subject: drive, vv: { a: 2 } }];

function fixture() {
  const db = {
    flush: vi.fn().mockResolvedValue(undefined),
    getVersionVectorsForDrive: vi.fn().mockResolvedValue({ [drive]: { a: 2 } }),
    getResourceWithSnapshot: vi
      .fn()
      .mockResolvedValue({ jsonAd: '{}', snapshot: new Uint8Array([1]) }),
    getBlob: vi.fn().mockResolvedValue(null),
    blake3Hash: vi.fn().mockResolvedValue(new Uint8Array(32)),
  };

  return {
    db,
    /** Verify with fetchers that bring nothing, so what is missing fails. */
    verify: (items = inventory) =>
      completeLocalDriveCopy(db as unknown as ClientDbWorker, drive, items, {
        resources: async () => {},
        blobs: async () => {},
      }),
  };
}

describe('verified local drive copy', () => {
  it('accepts a complete local history', async () => {
    await expect(fixture().verify()).resolves.toBeUndefined();
  });
  it('rejects an empty or incomplete server inventory', async () => {
    await expect(fixture().verify([])).rejects.toThrow('inventory');
  });
  it('rejects missing history even with a cached resource', async () => {
    const f = fixture();
    f.db.getVersionVectorsForDrive.mockResolvedValue({ [drive]: { a: 1 } });
    await expect(f.verify()).rejects.toThrow('could not download 1 item(s)');
  });
  it('rejects a missing attachment', async () => {
    const f = fixture();
    f.db.getResourceWithSnapshot.mockResolvedValue({
      jsonAd: JSON.stringify({
        'https://atomicdata.dev/properties/blob': `did:ad:blob:${'00'.repeat(32)}`,
      }),
      snapshot: new Uint8Array([1]),
    });
    await expect(f.verify()).rejects.toThrow('could not download 1 file(s)');
    f.db.getBlob.mockResolvedValue(new Uint8Array([2]));
    await expect(f.verify()).resolves.toBeUndefined();
    f.db.blake3Hash.mockResolvedValue(new Uint8Array(32).fill(1));
    await expect(f.verify()).rejects.toThrow('could not be verified');
  });

  it('counts a resource without local history as one to download', async () => {
    const f = fixture();
    f.db.getResourceWithSnapshot.mockResolvedValue({
      jsonAd: null,
      snapshot: null,
    });
    await expect(f.verify()).rejects.toThrow('could not download 1 item(s)');
  });
  it('rejects an inventory with a malformed counter', async () => {
    await expect(
      fixture().verify([{ subject: drive, vv: { a: -1 } }]),
    ).rejects.toThrow('inventory');
  });
});

describe('completing a local drive copy', () => {
  it('downloads what is behind before verifying', async () => {
    const f = fixture();
    f.db.getVersionVectorsForDrive.mockResolvedValueOnce({});
    const resources = vi.fn().mockResolvedValue(undefined);
    const blobs = vi.fn().mockResolvedValue(undefined);
    await completeLocalDriveCopy(
      f.db as unknown as ClientDbWorker,
      drive,
      inventory,
      { resources, blobs },
    );
    expect(resources).toHaveBeenCalledWith([drive]);
    expect(blobs).not.toHaveBeenCalled();
  });
  it('does nothing when the copy is complete', async () => {
    const f = fixture();
    const resources = vi.fn();
    await completeLocalDriveCopy(
      f.db as unknown as ClientDbWorker,
      drive,
      inventory,
      { resources, blobs: vi.fn() },
    );
    expect(resources).not.toHaveBeenCalled();
  });
  it('names the files the server could not send', async () => {
    const f = fixture();
    f.db.getResourceWithSnapshot.mockResolvedValue({
      jsonAd: JSON.stringify({
        'https://atomicdata.dev/properties/blob': `did:ad:blob:${'00'.repeat(32)}`,
      }),
      snapshot: new Uint8Array([1]),
    });
    const blobs = vi.fn().mockResolvedValue(undefined);
    await expect(
      completeLocalDriveCopy(
        f.db as unknown as ClientDbWorker,
        drive,
        inventory,
        { resources: vi.fn(), blobs },
      ),
    ).rejects.toThrow('the server no longer has those files');
    expect(blobs).toHaveBeenCalledOnce();
  });
});

/** The desktop app's virtual drive stores a large file in chunks, with nothing
 *  under the hash of the whole. */
describe('a file in chunks', () => {
  const hashOf = (bytes: Uint8Array) => bytesToHex(blake3(bytes));
  const [one, two, whole] = [[1, 2], [3], [1, 2, 3]].map(
    b => new Uint8Array(b),
  );

  function withChunks(...here: Uint8Array[]) {
    const f = fixture();
    const blobs = new Map(here.map(bytes => [hashOf(bytes), bytes]));
    const jsonAd = JSON.stringify({
      'https://atomicdata.dev/properties/blob': `atomic:blob:${hashOf(whole)}`,
      'https://atomicdata.dev/properties/chunks': [one, two].map(
        chunk => `atomic:blob:${hashOf(chunk)}`,
      ),
    });
    f.db.getResourceWithSnapshot.mockResolvedValue({
      jsonAd,
      snapshot: new Uint8Array([1]),
    });
    f.db.getBlob.mockImplementation(
      async (hash: Uint8Array) => blobs.get(bytesToHex(hash)) ?? null,
    );
    f.db.blake3Hash.mockImplementation(async (b: Uint8Array) => blake3(b));

    return { ...f, blobs, client: f.db as unknown as ClientDbWorker };
  }

  it('is complete when its chunks are here', async () => {
    const f = withChunks(one, two);
    await expect(f.verify()).resolves.toBeUndefined();
    expect(
      (await localAttachmentHashes(f.client, [drive])).map(bytesToHex),
    ).toEqual([hashOf(one), hashOf(two)]);
  });

  it('downloads the chunks that are not, and counts as one file', async () => {
    const f = withChunks();
    await expect(f.verify()).rejects.toThrow('could not download 1 file(s)');

    f.blobs.set(hashOf(one), one);
    const asked: string[] = [];
    await completeLocalDriveCopy(f.client, drive, inventory, {
      resources: async () => {},
      blobs: async hashes => {
        asked.push(...hashes.map(bytesToHex));
        f.blobs.set(hashOf(two), two);
      },
    });
    expect(asked).toEqual([hashOf(two)]);
  });
});
