import { describe, expect, it, vi } from 'vitest';
import type { ClientDbWorker } from './client-db.js';
import { completeLocalDriveCopy } from './local-drive-copy.js';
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
