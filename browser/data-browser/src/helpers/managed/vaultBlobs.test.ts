import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  backupDrive,
  restoreDrive,
  restoreDriveBlobs,
  type VaultBlobDb,
  type VaultBlobPlan,
  type VaultCapableDb,
} from './vault';
import { missingDriveFiles, repairDriveFiles } from './vaultFileRepair';
import type { VaultFiles } from './vaultFiles';

/**
 * File bytes through the hosted client, against a mocked control plane.
 *
 * Hashing, chunking, sealing and opening are Rust (`atomic_lib::vault::sync`,
 * tested there, including the two-vault and corruption cases). These cover
 * what only TypeScript does: which requests go out in which order, that only
 * sealed bytes are uploaded, that `retain-blobs` is never called, and how a
 * restore counts what it found.
 */

const PSEUDONYM = 'testpseudonym';
const DEVICE = '03'.repeat(32);

/** A database that writes `DEVICE` and has seen all the vault reports of it. */
const vaultLane: VaultCapableDb['vaultLane'] = (_drive, lanes) => ({
  lane: DEVICE,
  segment: lanes[DEVICE] ?? 0,
});
const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const CHUNK = 4;
const OVERHEAD = 46;
const SEALED = 0x5e;

/** What the vault calls a file: unrelated to its plain hash. */
const idOf = (hash: string) => `1d${hash.slice(2)}`;

const key = (id: string, n: number) =>
  `vault/${PSEUDONYM}/blobs/${id}/${String(n).padStart(6, '0')}`;

const PASS = {
  driveSubject: 'did:ad:drive',
  drivePseudonym: PSEUDONYM,
  devicePubkey: DEVICE,
  driveKey: new Uint8Array(32).fill(7),
  segment: 1,
  checkpointN: 1,
  driveHasCheckpoint: true,
  observedLanes: {},
};

type Call = { url: string; method: string; body?: unknown; headers?: unknown };

const filesOf = (
  hashes: string[],
  cutInto: Record<string, string[]> = {},
): VaultFiles => new Map(hashes.map(hash => [hash, cutInto[hash] ?? []]));

/** A db whose files are cut into 4-byte chunks. Only one file is open at once. */
function fakeDb(
  files: Record<string, Uint8Array>,
  referenced = Object.keys(files),
  cutInto: Record<string, string[]> = {},
) {
  let open: string | null = null;
  const local = new Map(Object.entries(files));
  const opened: string[] = [];
  const restored = new Map<string, Uint8Array[]>();
  const db = {
    vaultExport: vi.fn(async () => null),
    vaultImport: vi.fn(async () => ({
      packsRead: 1,
      resourcesRestored: 2,
      tombstonesApplied: 0,
      objectsSkipped: 0,
      objectsUnreadable: 0,
    })),
    vaultCommitSegment: vi.fn(),
    vaultLane,
    vaultPullPlan: vi.fn(),
    vaultFileChunks: vi.fn(async () => filesOf(referenced, cutInto)),
    vaultBlobPresent: vi.fn(async (hash: string) => local.has(hash)),
    vaultBlobOpen: vi.fn(
      async (
        hash: string,
        _key: Uint8Array,
        _epoch: number,
      ): Promise<VaultBlobPlan> => {
        opened.push(hash);
        open = hash;
        const bytes = local.get(hash);

        if (!bytes)
          return { status: 'missing', size: 0, blobId: '', chunks: [] };

        return {
          status: 'ready',
          size: bytes.length,
          blobId: idOf(hash),
          chunks: Array.from(
            { length: Math.ceil(bytes.length / CHUNK) },
            (_, i) => {
              const length = Math.min(CHUNK, bytes.length - i * CHUNK);

              return {
                index: i,
                offset: i * CHUNK,
                length,
                sealedLength: length + OVERHEAD,
              };
            },
          ),
        };
      },
    ),
    vaultBlobChunk: vi.fn(
      async (hash: string, _key: Uint8Array, _epoch: number, i: number) => {
        expect(open).toBe(hash);
        const plain = local.get(hash)!.slice(i * CHUNK, (i + 1) * CHUNK);

        return new Uint8Array(plain.length + OVERHEAD).fill(SEALED);
      },
    ),
    vaultBlobClose: vi.fn(async () => {
      open = null;
    }),
    // The real work (decrypt, plain BLAKE3, match to a wanted hash) is Rust. A
    // chunk starting with 0xff stands for one that does not open.
    vaultBlobRestore: vi.fn(
      async (
        _key: Uint8Array,
        _epoch: number,
        blobId: string,
        chunks: Uint8Array[],
        wanted: string[],
      ) => {
        if (chunks.some(c => c[0] === 0xff)) {
          return { status: 'unreadable' as const };
        }

        const hash = ['aa', 'bb', 'cc', 'dd', 'ee']
          .map(b => b.repeat(32))
          .find(h => idOf(h) === blobId);

        if (!hash || !wanted.includes(hash)) {
          return { status: 'unreferenced' as const };
        }

        restored.set(hash, chunks);
        local.set(hash, new Uint8Array(0));

        return { status: 'restored' as const, hash };
      },
    ),
  } satisfies VaultCapableDb & VaultBlobDb;

  return Object.assign(db, { opened, restored });
}

type Portal = {
  calls: Call[];
  /** Objects this vault already references, as `list-objects` returns them. */
  objects: {
    object_id: string;
    object_key: string;
    kind: string;
    size_bytes: number;
    content_hash?: string;
  }[];
  putStatus: number;
  downloads: Record<string, Uint8Array | number>;
  retain: string[][];
};

function portal(overrides: Partial<Portal> = {}): Portal {
  const state: Portal = {
    calls: [],
    objects: [],
    putStatus: 200,
    downloads: {},
    retain: [],
    ...overrides,
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body =
        typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;

      state.calls.push({ url, method, body, headers: init?.headers });
      const json = (value: unknown) =>
        ({ ok: true, status: 200, json: async () => value }) as Response;

      if (url.endsWith('/state')) return json({ lanes: {} });
      if (url.endsWith('/objects')) return json(state.objects);

      if (url.endsWith('/upload-urls')) {
        const objects = body.objects as {
          content_hash: string;
          chunk_index: number;
          size_bytes: number;
        }[];

        return json({
          uploads: objects.map(o => {
            const object_key = key(o.content_hash, o.chunk_index);
            const existing = state.objects.find(
              e => e.object_key === object_key,
            );

            return {
              object_id:
                existing?.object_id ??
                `id-${o.content_hash.slice(0, 2)}-${o.chunk_index}`,
              object_key,
              url: existing ? '' : `https://s3.test/${object_key}`,
              method: 'PUT',
              headers: [['content-length', String(o.size_bytes)]],
              size_bytes: o.size_bytes,
              already_stored: Boolean(existing),
            };
          }),
        });
      }

      if (url.endsWith('/confirm-upload')) {
        return json({ confirmed: body.confirmations.length, used_bytes: 0 });
      }

      if (url.endsWith('/retain-blobs')) {
        state.retain.push(body.hashes);

        return json({
          retained: body.hashes.length,
          marked_unused: 0,
          unknown_hashes: 0,
        });
      }

      if (url.endsWith('/download-urls')) {
        return json({
          downloads: (body.object_ids as string[]).map(id => {
            const object = state.objects.find(o => o.object_id === id)!;

            return {
              object_id: id,
              object_key: object.object_key,
              url: `https://s3.test/${object.object_key}`,
            };
          }),
        });
      }

      if (url.startsWith('https://s3.test/') && method === 'PUT') {
        return {
          ok: state.putStatus < 400,
          status: state.putStatus,
        } as Response;
      }

      if (url.startsWith('https://s3.test/')) {
        const bytes = state.downloads[url.replace('https://s3.test/', '')];

        if (typeof bytes === 'number')
          return { ok: false, status: bytes } as Response;

        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => bytes!.buffer,
        } as Response;
      }

      return json({});
    }),
  );

  return state;
}

const urls = (p: Portal, suffix: string) =>
  p.calls.filter(c => c.url.endsWith(suffix));

/** A `localStorage` that survives between passes within one test. */
function stubStorage() {
  const data = new Map<string, string>();

  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  });
}

beforeEach(() => {
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://control.test');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const stored = (hash: string, n: number) => ({
  object_id: `x${hash.slice(0, 2)}${n}`,
  object_key: key(idOf(hash), n),
  kind: 'blob',
  size_bytes: CHUNK + OVERHEAD,
  content_hash: idOf(hash),
});

describe('backing up file bytes', () => {
  it('uploads sealed chunks under the per-vault id and confirms them together', async () => {
    const db = fakeDb({ [HASH_A]: new Uint8Array(10).fill(1) });
    const p = portal();

    const outcome = await backupDrive({ db, ...PASS });

    expect(outcome).toMatchObject({
      status: 'nothing-to-do',
      blobs: { uploaded: 1, bytesUploaded: 10 + 3 * OVERHEAD },
    });
    expect(db.vaultBlobOpen).toHaveBeenCalledWith(HASH_A, PASS.driveKey, 1);

    const upload = urls(p, '/upload-urls')[0].body as {
      objects: Record<string, unknown>[];
    };
    // The control plane is told the id (never the plain hash) and the sealed
    // size; no chunk count, no proof.
    expect(upload.objects).toEqual(
      [0, 1, 2].map(i => ({
        kind: 'blob',
        size_bytes: (i === 2 ? 2 : 4) + OVERHEAD,
        key_epoch: 1,
        content_hash: idOf(HASH_A),
        chunk_index: i,
      })),
    );
    expect(JSON.stringify(p.calls)).not.toContain(HASH_A);

    const puts = p.calls.filter(c => c.method === 'PUT');
    expect(puts.map(c => c.url)).toEqual(
      [0, 1, 2].map(i => `https://s3.test/${key(idOf(HASH_A), i)}`),
    );

    // Ciphertext only: every body is the sealed chunk, never the plaintext.
    for (const put of puts) {
      expect(put.headers).toEqual({});
      expect((put.body as Uint8Array)[0]).toBe(SEALED);
    }

    const confirms = urls(p, '/confirm-upload');
    expect(confirms).toHaveLength(1);
    expect(confirms[0].body).toEqual({
      confirmations: [0, 1, 2].map(i => ({
        object_id: `id-1d-${i}`,
        size_bytes: (i === 2 ? 2 : 4) + OVERHEAD,
        content_hash: idOf(HASH_A),
      })),
    });
    expect(db.vaultBlobClose).toHaveBeenCalled();
  });

  it('never calls retain-blobs, however many files are backed up', async () => {
    const db = fakeDb({
      [HASH_A]: new Uint8Array(4),
      [HASH_B]: new Uint8Array(4),
    });
    const p = portal();

    const outcome = await backupDrive({ db, ...PASS });

    expect(outcome.blobs).toMatchObject({ uploaded: 2 });
    expect(urls(p, '/retain-blobs')).toHaveLength(0);
  });

  it('does not issue a request that could drop a photo another device added', async () => {
    // Device B added HASH_B and the vault holds its blob. Device A has not
    // synced it (it is neither referenced nor on disk here) and runs a
    // checkpoint pass, as "Compress now" does.
    const db = fakeDb({ [HASH_A]: new Uint8Array(4) });
    const p = portal({ objects: [stored(HASH_B, 0)] });

    await backupDrive({ db, ...PASS });

    expect(urls(p, '/retain-blobs')).toHaveLength(0);
    expect(p.retain).toHaveLength(0);
    expect(p.calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('leaves the stored files alone when they are still coming in after a restore', async () => {
    // The drive names both files. A is here, B is still being fetched.
    const db = fakeDb({ [HASH_A]: new Uint8Array(4) }, [HASH_A, HASH_B]);
    const p = portal({ objects: [stored(HASH_A, 0), stored(HASH_B, 0)] });

    const outcome = await backupDrive({ db, ...PASS });

    expect(outcome.blobs).toMatchObject({
      uploaded: 0,
      alreadyStored: 1,
      missing: 1,
    });
    expect(urls(p, '/retain-blobs')).toHaveLength(0);
    expect(p.calls.some(c => c.method === 'DELETE')).toBe(false);
    // Nor does anything it sends call B missing.
    expect(JSON.stringify(p.calls)).not.toContain(idOf(HASH_B));
  });

  it('does not call retain-blobs with an empty file set either', async () => {
    const db = fakeDb({}, []);
    const p = portal();

    await backupDrive({ db, ...PASS });

    expect(urls(p, '/retain-blobs')).toHaveLength(0);
  });

  it('does not read, upload or confirm a file this vault already holds', async () => {
    const db = fakeDb({ [HASH_A]: new Uint8Array(10) });
    const p = portal({ objects: [0, 1, 2].map(i => stored(HASH_A, i)) });

    const outcome = await backupDrive({ db, ...PASS });

    // The id needs the bytes, so the file is read once to learn it...
    expect(db.vaultBlobOpen).toHaveBeenCalledTimes(1);
    expect(outcome.blobs).toMatchObject({ alreadyStored: 1, uploaded: 0 });
    expect(p.calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    expect(urls(p, '/confirm-upload')).toHaveLength(0);
  });

  it('remembers ids so a later pass does not read files again', async () => {
    stubStorage();
    const db = fakeDb({ [HASH_A]: new Uint8Array(10).fill(1) });
    const p = portal();

    await backupDrive({ db, ...PASS });
    // The vault now lists what the first pass uploaded.
    p.objects = [0, 1, 2].map(i => stored(HASH_A, i));
    db.vaultBlobOpen.mockClear();
    const second = await backupDrive({ db, ...PASS });

    expect(db.vaultBlobOpen).not.toHaveBeenCalled();
    expect(second.blobs).toMatchObject({ alreadyStored: 1, uploaded: 0 });
    expect(p.retain).toHaveLength(0);
  });

  it('fills missing final chunks even after caching the file plan', async () => {
    stubStorage();
    const db = fakeDb({ [HASH_A]: new Uint8Array(10).fill(1) });
    const p = portal({ putStatus: 503 });

    await expect(backupDrive({ db, ...PASS })).rejects.toThrow();
    p.objects = [stored(HASH_A, 0)];
    p.putStatus = 200;
    p.calls.length = 0;

    const retried = await backupDrive({ db, ...PASS });

    expect(retried.blobs).toMatchObject({ uploaded: 1, alreadyStored: 0 });
    expect(
      p.calls.filter(call => call.method === 'PUT').map(call => call.url),
    ).toEqual([1, 2].map(n => `https://s3.test/${key(idOf(HASH_A), n)}`));
  });

  it('sends only the chunks the vault does not hold yet', async () => {
    const db = fakeDb({ [HASH_A]: new Uint8Array(10).fill(1) });
    const p = portal({ objects: [stored(HASH_A, 0)] });

    const outcome = await backupDrive({ db, ...PASS });

    expect(outcome.blobs).toMatchObject({ uploaded: 1 });
    expect(p.calls.filter(c => c.method === 'PUT').map(c => c.url)).toEqual(
      [1, 2].map(i => `https://s3.test/${key(idOf(HASH_A), i)}`),
    );
    expect(
      (urls(p, '/confirm-upload')[0].body as { confirmations: unknown[] })
        .confirmations,
    ).toHaveLength(2);
  });

  it('fails when a PUT is rejected and confirms nothing', async () => {
    const db = fakeDb({ [HASH_A]: new Uint8Array(4) });
    const p = portal({ putStatus: 500 });

    await expect(backupDrive({ db, ...PASS })).rejects.toThrow(
      'Vault file upload failed (500)',
    );

    expect(urls(p, '/confirm-upload')).toHaveLength(0);
    expect(p.retain).toHaveLength(0);
    // Still released, so the next file read starts clean.
    expect(db.vaultBlobClose).toHaveBeenCalled();
  });

  it('batches files so one upload-urls call never exceeds 16 objects, and a file is never split', async () => {
    const files: Record<string, Uint8Array> = {};

    for (let i = 0; i < 4; i++) {
      files[i.toString(16).padStart(2, '0').repeat(32)] = new Uint8Array(
        CHUNK * 7,
      );
    }

    const db = fakeDb(files);
    const p = portal();

    await backupDrive({ db, ...PASS });

    const sizes = urls(p, '/upload-urls').map(
      c =>
        new Set(
          (c.body as { objects: { content_hash: string }[] }).objects.map(
            o => o.content_hash,
          ),
        ).size,
    );
    expect(sizes).toEqual([2, 2]);
  });

  it('reports files too large for a vault', async () => {
    const db = fakeDb({ [HASH_A]: new Uint8Array(4) });
    db.vaultBlobOpen.mockResolvedValueOnce({
      status: 'tooLarge',
      size: 1e12,
      blobId: '',
      chunks: [],
    });
    const p = portal();

    const outcome = await backupDrive({ db, ...PASS });

    expect(outcome.blobs).toMatchObject({ tooLarge: 1, uploaded: 0 });
    expect(p.retain).toHaveLength(0);
  });

  it('leaves a db without file support alone', async () => {
    const db: VaultCapableDb = {
      vaultExport: vi.fn(async () => null),
      vaultImport: vi.fn(),
      vaultCommitSegment: vi.fn(),
      vaultLane,
      vaultPullPlan: vi.fn(),
    };
    const p = portal();

    expect(await backupDrive({ db, ...PASS })).toEqual({
      status: 'nothing-to-do',
    });
    expect(p.calls).toHaveLength(0);
  });
});

describe('restoring file bytes', () => {
  const objects = (hash: string, n: number) =>
    Array.from({ length: n }, (_, i) => stored(hash, i));
  const history = {
    object_id: 'seg',
    object_key: `vault/${PSEUDONYM}/lanes/${DEVICE}/seg-000001.pack`,
    kind: 'pack',
    size_bytes: 8,
  };
  const restoreArgs = {
    driveSubject: 'did:ad:drive',
    drivePseudonym: PSEUDONYM,
    driveKey: new Uint8Array(32).fill(7),
  };

  it('hands only sealed history to the importer, then opens each stored file and matches it by hash', async () => {
    const db = fakeDb({}, [HASH_A]);
    db.vaultBlobPresent.mockResolvedValue(false);
    const p = portal({
      objects: [history, ...objects(HASH_A, 2), ...objects(HASH_B, 1)],
      downloads: {
        [history.object_key]: new Uint8Array(8),
        [key(idOf(HASH_A), 0)]: new Uint8Array(4).fill(1),
        [key(idOf(HASH_A), 1)]: new Uint8Array(2).fill(2),
        [key(idOf(HASH_B), 0)]: new Uint8Array(4).fill(3),
      },
    });

    const outcome = await restoreDrive({ db, ...restoreArgs });

    const imported = (db.vaultImport.mock.calls[0] as unknown[])[4] as {
      objectKey: string;
    }[];
    expect(imported.map(o => o.objectKey)).toEqual([history.object_key]);
    expect(db.vaultBlobRestore).toHaveBeenCalledWith(
      restoreArgs.driveKey,
      1,
      idOf(HASH_A),
      [new Uint8Array(4).fill(1), new Uint8Array(2).fill(2)],
      [HASH_A],
    );
    expect(outcome).toMatchObject({
      resourcesRestored: 2,
      blobs: { restored: 1, present: 0, missing: 0, unreadable: 0 },
    });
    // Everything wanted is back, so the rest of the vault is not downloaded.
    expect(p.calls.some(c => c.url.includes(idOf(HASH_B)))).toBe(false);
    expect(db.restored.get(HASH_A)).toHaveLength(2);
  });

  it('reports present, missing and unreadable files instead of hiding them', async () => {
    const hashC = 'cc'.repeat(32);
    const hashD = 'dd'.repeat(32);
    const db = fakeDb({ [HASH_A]: new Uint8Array(1) }, [
      HASH_A,
      HASH_B,
      hashC,
      hashD,
    ]);
    portal({
      objects: [history, ...objects(hashC, 1), ...objects(hashD, 1)],
      downloads: {
        [history.object_key]: new Uint8Array(8),
        // C downloads but does not open; D's chunk is gone from storage.
        [key(idOf(hashC), 0)]: new Uint8Array(4).fill(0xff),
        [key(idOf(hashD), 0)]: 404,
      },
    });

    const outcome = await restoreDrive({ db, ...restoreArgs });

    // A is on this device, B was never uploaded, C and D cannot be read: three
    // wanted files are still absent, two of which are explained as unreadable.
    expect(outcome.blobs).toEqual({
      restored: 0,
      present: 1,
      missing: 1,
      unreadable: 2,
    });
  });

  it('counts a stored file with a gap in its chunks as unreadable without downloading it', async () => {
    const db = fakeDb({}, [HASH_A]);
    db.vaultBlobPresent.mockResolvedValue(false);
    const p = portal({
      objects: [history, stored(HASH_A, 0), stored(HASH_A, 2)],
      downloads: { [history.object_key]: new Uint8Array(8) },
    });

    const outcome = await restoreDrive({ db, ...restoreArgs });

    expect(outcome.blobs).toMatchObject({ restored: 0, unreadable: 1 });
    expect(db.vaultBlobRestore).not.toHaveBeenCalled();
    expect(p.calls.some(c => c.url.includes(idOf(HASH_A)))).toBe(false);
  });

  it('lists nothing when no file is missing, and downloads no file it already knows', async () => {
    stubStorage();
    const db = fakeDb({ [HASH_A]: new Uint8Array(4) });
    const p = portal({
      objects: [...objects(HASH_A, 1), ...objects(HASH_B, 1)],
      downloads: { [key(idOf(HASH_B), 0)]: new Uint8Array(4).fill(3) },
    });
    const args = {
      db,
      driveSubject: restoreArgs.driveSubject,
      drivePseudonym: PSEUDONYM,
      driveKey: restoreArgs.driveKey,
      keyEpoch: 1,
    };

    await restoreDriveBlobs(args);
    expect(p.calls).toHaveLength(0);

    // This device uploaded A, so it knows A's id.
    await backupDrive({ db, ...PASS });
    p.calls.length = 0;
    db.vaultFileChunks.mockResolvedValue(filesOf([HASH_A, HASH_B]));

    expect(await restoreDriveBlobs(args)).toMatchObject({
      restored: 1,
      present: 1,
    });
    expect(p.calls.some(c => c.url.includes(idOf(HASH_A)))).toBe(false);
  });

  it('does not restore files from a backup file source', async () => {
    const db = fakeDb({}, [HASH_A]);
    const p = portal();

    const outcome = await restoreDrive({
      db,
      ...restoreArgs,
      source: async () => [
        { objectKey: history.object_key, sealed: new Uint8Array(8) },
      ],
    });

    expect(outcome.blobs).toBeUndefined();
    expect(p.calls.map(c => c.url)).toEqual([
      expect.stringMatching(/\/state$/),
    ]);
  });

  describe('repairing files that are missing on this device', () => {
    const HASH_C = 'cc'.repeat(32);
    const args = { ...restoreArgs, keyEpoch: 1 };
    const body = (hash: string, byte = 1) => ({
      [key(idOf(hash), 0)]: new Uint8Array(4).fill(byte),
    });

    it('fetches only file contents, and only the missing ones', async () => {
      const db = fakeDb({ [HASH_A]: new Uint8Array(1) }, [HASH_A, HASH_B]);
      const p = portal({
        objects: [history, ...objects(HASH_B, 1), ...objects(HASH_C, 1)],
        downloads: body(HASH_B),
      });

      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 1,
        missing: 0,
      });
      expect(db.vaultImport).not.toHaveBeenCalled();
      expect([...db.restored.keys()]).toEqual([HASH_B]);
      // Neither the history nor a file that is not needed is downloaded.
      expect(
        p.calls.filter(c => c.url.startsWith('https://s3.test/')),
      ).toHaveLength(1);
    });

    it('asks nothing of the vault when no file is missing', async () => {
      const db = fakeDb({ [HASH_A]: new Uint8Array(1) });
      const p = portal();

      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 0,
        missing: 0,
      });
      expect(p.calls).toHaveLength(0);
    });

    it('leaves out a file that was deleted before its turn came', async () => {
      const db = fakeDb({}, [HASH_A]);
      portal({ objects: objects(HASH_A, 1), downloads: body(HASH_A) });
      db.vaultFileChunks
        .mockResolvedValueOnce(filesOf([HASH_A]))
        .mockResolvedValue(new Map());

      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 0,
        missing: 0,
      });
      expect(db.restored.size).toBe(0);
    });

    it('reads which files the drive has once per batch of downloads', async () => {
      const hashes = ['a', 'b', 'c', 'd', 'e', 'f'].map(c => c.repeat(64));
      const db = fakeDb({}, hashes);
      portal({
        objects: hashes.flatMap(hash => objects(hash, 1)),
        downloads: Object.assign({}, ...hashes.map(hash => body(hash))),
      });
      // The last one is deleted while the first four come in.
      db.vaultFileChunks.mockImplementation(async () =>
        filesOf(db.restored.size === 0 ? hashes : hashes.slice(0, 5)),
      );

      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 5,
        missing: 0,
      });
      expect([...db.restored.keys()]).toEqual(hashes.slice(0, 5));
      // Before and after, and for the two batches.
      expect(db.vaultFileChunks).toHaveBeenCalledTimes(4);
    });

    it('counts what is still missing on this device, and finds it on a retry', async () => {
      const db = fakeDb({}, [HASH_A, HASH_B]);
      const p = portal({
        objects: [...objects(HASH_A, 1), ...objects(HASH_B, 1)],
        // A does not open.
        downloads: { ...body(HASH_A, 0xff), ...body(HASH_B) },
      });

      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 1,
        missing: 1,
      });

      p.downloads = body(HASH_A);
      expect(await repairDriveFiles({ db, ...args })).toEqual({
        recovered: 1,
        missing: 0,
      });
    });

    it('stores nothing after it was stopped', async () => {
      // Four go at once; it is stopped when the fifth is about to start.
      const hashes = [HASH_A, HASH_B, HASH_C, 'dd'.repeat(32), 'ee'.repeat(32)];
      const db = fakeDb({}, hashes);
      const p = portal({
        objects: hashes.flatMap(hash => objects(hash, 1)),
        downloads: Object.assign({}, ...hashes.map(hash => body(hash))),
      });
      const stop = new AbortController();

      await expect(
        repairDriveFiles({
          db,
          ...args,
          signal: stop.signal,
          onProgress: done => {
            if (done === 4) stop.abort();
          },
        }),
      ).rejects.toThrow();

      expect([...db.restored.keys()]).toEqual(hashes.slice(0, 4));
      expect(p.calls.at(-1)?.url).toContain(idOf(hashes[4]));
    });
  });
});

it('seals all chunks when another workspace backs up from the same database', async () => {
  const db = fakeDb({
    [HASH_A]: new Uint8Array(8),
    [HASH_B]: new Uint8Array(4),
  });
  db.vaultFileChunks
    .mockResolvedValueOnce(filesOf([HASH_A]))
    .mockResolvedValueOnce(filesOf([HASH_B]));
  portal();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && url.endsWith(key(idOf(HASH_A), 0))) {
        started.resolve();
        await resume.promise;
      }

      return fetch(url, init);
    }),
  );
  const first = backupDrive({ db, ...PASS });
  await started.promise;
  const second = backupDrive({
    db,
    ...PASS,
    driveSubject: 'did:ad:other',
    drivePseudonym: 'other',
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  resume.resolve();
  const results = await Promise.all([first, second]);

  expect(results.map(result => result.blobs?.uploaded)).toEqual([1, 1]);
});

/** What the virtual drive makes of a large file (`vaultFiles.ts`). */
describe('a file that is stored in chunks', () => {
  const [ONE, TWO, THREE] = ['bb', 'cc', 'dd'].map(b => b.repeat(32));
  const FILE = 'ff'.repeat(32);
  const bytes = () => new Uint8Array(CHUNK);
  const args = {
    driveSubject: PASS.driveSubject,
    drivePseudonym: PSEUDONYM,
    driveKey: PASS.driveKey,
    keyEpoch: 1,
  };
  const inVault = (...hashes: string[]) => ({
    objects: hashes.map(hash => stored(hash, 0)),
    downloads: Object.fromEntries(
      hashes.map(hash => [key(idOf(hash), 0), new Uint8Array(4).fill(1)]),
    ),
  });
  const sent = (p: Portal) =>
    p.calls.filter(c => c.method === 'PUT').map(c => c.url.split('/').at(-2));

  it('is backed up by chunk, and counted as one file', async () => {
    stubStorage();
    const db = fakeDb(
      { [HASH_A]: bytes(), [ONE]: bytes(), [TWO]: bytes(), [THREE]: bytes() },
      [HASH_A, FILE],
      { [FILE]: [ONE, TWO] },
    );
    const p = portal();

    const first = await backupDrive({ db, ...PASS });
    expect(first.blobs).toMatchObject({ uploaded: 2, missing: 0 });
    expect(sent(p)).toEqual([HASH_A, ONE, TWO].map(idOf));

    // An edit of the second chunk: the first is not sent again.
    p.objects.push(...[HASH_A, ONE, TWO].map(hash => stored(hash, 0)));
    p.calls.length = 0;
    db.vaultFileChunks.mockResolvedValue(
      filesOf([HASH_A, FILE], { [FILE]: [ONE, THREE] }),
    );
    const edited = await backupDrive({ db, ...PASS });
    expect(edited.blobs).toMatchObject({ uploaded: 1, alreadyStored: 1 });
    expect(sent(p)).toEqual([idOf(THREE)]);
  });

  it('is one missing file when chunks are not here, and as a whole it will do', async () => {
    const db = fakeDb({ [ONE]: bytes() }, [FILE], {
      [FILE]: [ONE, TWO, THREE],
    });
    const p = portal();
    const outcome = await backupDrive({ db, ...PASS });
    expect(outcome.blobs).toMatchObject({ uploaded: 0, missing: 1 });
    expect(sent(p)).toEqual([idOf(ONE)]);

    const whole = fakeDb({ [FILE]: bytes() }, [FILE], { [FILE]: [ONE, TWO] });
    const second = portal();
    expect((await backupDrive({ db: whole, ...PASS })).blobs).toMatchObject({
      uploaded: 1,
      missing: 0,
    });
    expect(sent(second)).toEqual([idOf(FILE)]);
  });

  it('comes back from its chunks, or from a whole that was stored before', async () => {
    for (const hashes of [[ONE, TWO], [HASH_A]]) {
      const [file, chunks] =
        hashes.length === 1 ? [HASH_A, [ONE, TWO]] : [FILE, hashes];
      const db = fakeDb({}, [file], { [file]: chunks });
      portal(inVault(...hashes));

      expect(await restoreDriveBlobs({ db, ...args })).toEqual({
        restored: 1,
        present: 0,
        missing: 0,
        unreadable: 0,
      });
      expect([...db.restored.keys()]).toEqual(hashes);
      expect(await missingDriveFiles(db, args.driveSubject)).toEqual(new Map());
    }
  });

  it('counts files, not chunks, in what a restore or a repair could not do', async () => {
    const db = fakeDb({ [ONE]: bytes() }, [FILE], {
      [FILE]: [ONE, TWO, THREE],
    });
    portal();
    expect(await restoreDriveBlobs({ db, ...args })).toMatchObject({
      restored: 0,
      missing: 1,
    });
    expect(await repairDriveFiles({ db, ...args })).toEqual({
      recovered: 0,
      missing: 1,
    });

    // Both chunks are damaged.
    const damaged = inVault(TWO, THREE);
    for (const body of Object.values(damaged.downloads)) body.fill(0xff);
    portal(damaged);
    expect(await restoreDriveBlobs({ db, ...args })).toMatchObject({
      missing: 0,
      unreadable: 1,
    });

    portal(inVault(TWO, THREE));
    expect(await repairDriveFiles({ db, ...args })).toEqual({
      recovered: 1,
      missing: 0,
    });
  });
});
