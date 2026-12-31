// @wc-ignore-file
import toast from 'react-hot-toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repairDriveFiles } from './vaultFileRepair';
import {
  restoreDrive,
  restoreDriveFiles,
  VaultSessionEndedError,
  type RestoreOutcome,
  type VaultCapableDb,
} from './vault';

const KEY = new Uint8Array(32).fill(7);
const DRIVE = 'did:ad:join-drive';
const PSEUDONYM = 'aa'.repeat(32);
const LANE = 'bb'.repeat(32);
const HISTORY = `vault/${PSEUDONYM}/checkpoints/ckpt-000001.loro`;

const outcome: RestoreOutcome = {
  packsRead: 1,
  resourcesRestored: 2,
  tombstonesApplied: 0,
  objectsSkipped: 0,
  objectsUnreadable: 0,
};

const hashOf = (n: number) => n.toString(16).padStart(2, '0').repeat(32);
const blobId = (n: number) => hashOf(n + 100);
const blobKey = (n: number) =>
  `vault/${PSEUDONYM}/blobs/${blobId(n)}/${String(0).padStart(6, '0')}`;

/** A vault with one checkpoint and `files` single-chunk files. */
function vault({ files = 0, history = [new Uint8Array([1, 2, 3, 4])] } = {}) {
  const gates: Record<string, PromiseWithResolvers<void> | undefined> = {};
  const listed: string[] = [];
  let failure: Error | undefined;
  let open = 0;
  let peak = 0;
  const objects = [
    {
      object_id: 'history',
      object_key: HISTORY,
      kind: 'checkpoint',
      size_bytes: history.reduce((sum, part) => sum + part.length, 0),
    },
    ...Array.from({ length: files }, (_, n) => ({
      object_id: `file-${n}`,
      object_key: blobKey(n),
      kind: 'blob',
      size_bytes: 1,
    })),
  ];

  const fetched: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (value: unknown) =>
        ({ ok: true, status: 200, json: async () => value }) as Response;

      if (url.endsWith('/state')) return json({ lanes: [], checkpoints: [] });

      if (url.endsWith('/objects')) {
        listed.push(url);

        return json(objects);
      }

      if (url.endsWith('/download-urls')) {
        const ids = JSON.parse(String(init?.body)).object_ids as string[];

        return json({
          downloads: ids.map(id => {
            const object = objects.find(o => o.object_id === id)!;

            return { ...object, url: `https://s3.test/${object.object_key}` };
          }),
        });
      }

      const key = url.replace('https://s3.test/', '');
      fetched.push(key);

      if (key !== HISTORY) {
        open++;
        peak = Math.max(peak, open);
        await gates.files?.promise;
        await Promise.resolve();
        open--;
        if (failure) throw failure;

        const n = objects.findIndex(o => o.object_key === key) - 1;

        return new Response(new Uint8Array([n]));
      }

      let part = 0;

      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (part > 0) await gates.history?.promise;
            const bytes = history[part++];
            if (bytes) controller.enqueue(bytes);
            else controller.close();
          },
        }),
      );
    }),
  );

  return {
    fetched,
    listed,
    peak: () => peak,
    fail: (error: Error | undefined) => (failure = error),
    hold(what: 'history' | 'files') {
      const gate = Promise.withResolvers<void>();
      gates[what] = gate;

      return gate.resolve;
    },
  };
}

function database(files = 0) {
  const present = new Set<string>();
  const importing: PromiseWithResolvers<void>[] = [];
  const db = {
    vaultExport: vi.fn(),
    vaultCommitSegment: vi.fn(),
    vaultLane: vi.fn(async () => ({ lane: LANE })),
    vaultImport: vi.fn(async () => {
      await importing[0]?.promise;

      return outcome;
    }),
    vaultFileChunks: vi.fn(
      async () =>
        new Map<string, string[]>(
          Array.from({ length: files }, (_, n) => [hashOf(n), []]),
        ),
    ),
    vaultBlobPresent: vi.fn(async (hash: string) => present.has(hash)),
    vaultBlobRestore: vi.fn(
      async (_k: Uint8Array, _e: number, id: string, chunks: Uint8Array[]) => {
        const hash = hashOf(chunks[0][0]);
        expect(id).toBe(blobId(chunks[0][0]));
        present.add(hash);

        return { status: 'restored' as const, hash };
      },
    ),
  };

  return Object.assign(db as typeof db & VaultCapableDb, {
    present,
    holdImport() {
      const gate = Promise.withResolvers<void>();
      importing.push(gate);

      return gate.resolve;
    },
  });
}

const args = (db: VaultCapableDb) => ({
  db,
  driveSubject: DRIVE,
  drivePseudonym: PSEUDONYM,
  driveKey: KEY,
});

/** `navigator.locks`, exclusive per name as in a browser. */
function exclusiveLocks() {
  const held = new Map<string, Promise<unknown>>();
  let peak = 0;
  let inside = 0;
  const request = vi.fn(
    (name: string, _options: unknown, work: () => Promise<unknown>) => {
      const before = held.get(name) ?? Promise.resolve();
      const run = before.then(async () => {
        peak = Math.max(peak, ++inside);

        return work().finally(() => inside--);
      });
      held.set(
        name,
        run.catch(() => undefined),
      );

      return run;
    },
  );
  vi.stubGlobal('navigator', { locks: { request } });

  return { request, peak: () => peak };
}

beforeEach(() => {
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://control.test');
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('one restore of a drive at a time', () => {
  it('joins the restore that runs: one import, the same outcome, progress for both', async () => {
    const cloud = vault({
      history: [new Uint8Array(1), new Uint8Array(3)],
    });
    const release = cloud.hold('history');
    const db = database();
    const first: number[] = [];
    const second: number[] = [];
    const a = restoreDrive({
      ...args(db),
      onProgress: (done, total) => first.push(done / total),
    });
    await vi.waitFor(() => expect(first).toEqual([0.25]));

    // The older spelling of the same drive, and its key as other bytes.
    const b = restoreDrive({
      ...args(db),
      driveSubject: DRIVE.replace('did:ad:', 'atomic:'),
      driveKey: KEY.slice(),
      onProgress: (done, total) => second.push(done / total),
    });
    expect(second).toEqual([0.25]);

    release();
    expect(await a).toMatchObject(outcome);
    expect(await b).toMatchObject(outcome);
    expect(first).toEqual([0.25, 1]);
    expect(second).toEqual([0.25, 1]);
    expect(db.vaultImport).toHaveBeenCalledOnce();
    expect(cloud.fetched).toEqual([HISTORY]);
  });

  it('takes the drive lock and picks a lane once for everyone who joins', async () => {
    vault();
    const locks = exclusiveLocks();
    const db = database();
    const release = db.holdImport();
    const first = restoreDrive(args(db));
    await vi.waitFor(() => expect(db.vaultImport).toHaveBeenCalled());
    // Joins while the first holds the lock: waiting for it would never end.
    const second = restoreDrive(args(db));
    release();
    expect(await first).toMatchObject(outcome);
    expect(await second).toMatchObject(outcome);
    expect(locks.request).toHaveBeenCalledOnce();
    expect(db.vaultLane).toHaveBeenCalledOnce();
    expect(db.vaultImport.mock.calls[0]).toContain(LANE);

    // One that comes after takes its own turn.
    await restoreDrive(args(db));
    expect(locks.request).toHaveBeenCalledTimes(2);
    expect(locks.peak()).toBe(1);
  });

  it('fails for everybody, and the next call starts afresh', async () => {
    vault();
    const db = database();
    db.vaultImport.mockRejectedValueOnce(new Error('disk full'));
    const results = await Promise.allSettled([
      restoreDrive(args(db)),
      restoreDrive(args(db)),
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(db.vaultImport).toHaveBeenCalledOnce();

    expect(await restoreDrive(args(db))).toMatchObject(outcome);
    expect(db.vaultImport).toHaveBeenCalledTimes(2);
  });

  it('starts afresh once the documents of the last one are in', async () => {
    vault();
    const db = database();
    await restoreDrive(args(db));
    await restoreDrive(args(db));
    expect(db.vaultImport).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['another account', { drivePseudonym: 'cc'.repeat(32) }],
    ['another key', { driveKey: new Uint8Array(32).fill(8) }],
    ['another key epoch', { keyEpoch: 2 }],
    ['another drive', { driveSubject: 'did:ad:other' }],
  ])('does not join for %s', async (_, other) => {
    vault();
    const db = database();
    await Promise.all([
      restoreDrive(args(db)),
      restoreDrive({ ...args(db), ...other }),
    ]);
    expect(db.vaultImport).toHaveBeenCalledTimes(2);
  });

  it('does not join for another database', async () => {
    vault();
    const one = database();
    const two = database();
    await Promise.all([restoreDrive(args(one)), restoreDrive(args(two))]);
    expect(one.vaultImport).toHaveBeenCalledOnce();
    expect(two.vaultImport).toHaveBeenCalledOnce();
  });

  it('ends only the caller whose session ended', async () => {
    vault();
    const db = database();
    const ended = restoreDrive({
      ...args(db),
      beforeImport: () => {
        throw new VaultSessionEndedError();
      },
    });
    const other = restoreDrive({ ...args(db), beforeImport: () => undefined });
    await expect(ended).rejects.toThrow(VaultSessionEndedError);
    expect(await other).toMatchObject(outcome);
    expect(db.vaultImport).toHaveBeenCalledOnce();
  });

  it('imports nothing when nobody is left', async () => {
    vault();
    const db = database();

    const beforeImport = () => {
      throw new VaultSessionEndedError();
    };

    const results = await Promise.allSettled([
      restoreDrive({ ...args(db), beforeImport }),
      restoreDrive({ ...args(db), beforeImport }),
    ]);
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(db.vaultImport).not.toHaveBeenCalled();
  });

  it('checks the session of someone who joins during the import', async () => {
    vault();
    const db = database();
    const release = db.holdImport();
    const first = restoreDrive(args(db));
    await vi.waitFor(() => expect(db.vaultImport).toHaveBeenCalled());
    const late = restoreDrive({
      ...args(db),
      beforeImport: async () => {
        throw new VaultSessionEndedError();
      },
    });
    const refused = expect(late).rejects.toThrow(VaultSessionEndedError);
    release();
    await refused;
    expect(await first).toMatchObject(outcome);
  });
});

describe('a restore that misses documents', () => {
  const partial = { ...outcome, objectsUnreadable: 1 };

  it('is reported once, however many callers opened the drive', async () => {
    vault();
    const report = vi.spyOn(toast, 'error').mockReturnValue('');
    const db = database();
    db.vaultImport.mockResolvedValue(partial);
    const opens = { ...args(db), filesInBackground: true };
    await Promise.all([restoreDrive(opens), restoreDrive(opens)]);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ id: 'incomplete-restore-history' }),
    );

    // Restoring again is another restore.
    await restoreDrive(opens);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the caller shows the outcome itself', partial, false],
    [
      'nothing came back, which is a failure',
      { ...partial, resourcesRestored: 0 },
      true,
    ],
    ['it is complete', outcome, true],
  ])('is not reported when %s', async (_, result, filesInBackground) => {
    vault();
    const report = vi.spyOn(toast, 'error').mockReturnValue('');
    const db = database();
    db.vaultImport.mockResolvedValue(result);
    await restoreDrive({ ...args(db), filesInBackground });
    expect(report).not.toHaveBeenCalled();
  });
});

describe('files after the documents', () => {
  it('returns before the files when asked, and waits for them otherwise', async () => {
    const cloud = vault({ files: 2 });
    const release = cloud.hold('files');
    const db = database(2);
    let waited = false;
    const waiting = restoreDrive(args(db)).then(result => {
      waited = true;

      return result;
    });
    const early = await restoreDrive({ ...args(db), filesInBackground: true });
    expect(early).toMatchObject(outcome);
    expect(early.blobs).toBeUndefined();
    expect(db.present.size).toBe(0);
    expect(waited).toBe(false);

    release();
    const blobs = { restored: 2, present: 0, missing: 0, unreadable: 0 };
    expect(await early.files).toEqual(blobs);
    expect((await waiting).blobs).toEqual(blobs);
    expect(db.vaultBlobRestore).toHaveBeenCalledTimes(2);
  });

  it('fetches at most four small files at once', async () => {
    const cloud = vault({ files: 10 });
    const db = database(10);
    const { blobs } = await restoreDrive(args(db));
    expect(blobs?.restored).toBe(10);
    expect(cloud.peak()).toBe(4);
  });

  it('stops storing files when the session ends', async () => {
    vault({ files: 6 });
    const db = database(6);
    let signedIn = true;
    db.vaultBlobRestore.mockImplementationOnce(async () => {
      signedIn = false;

      return { status: 'restored' as const, hash: hashOf(0) };
    });
    const { files } = await restoreDrive({
      ...args(db),
      filesInBackground: true,
      beforeImport: () => {
        if (!signedIn) throw new VaultSessionEndedError();
      },
    });
    await expect(files).rejects.toThrow(VaultSessionEndedError);
    expect(db.vaultBlobRestore.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('goes on after an interruption without fetching what is here again', async () => {
    const cloud = vault({ files: 6 });
    const db = database(6);
    // The network goes after the first four.
    const calls = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).startsWith('https://s3.test/') && db.present.size >= 4)
        throw new TypeError('Failed to fetch');

      return calls(url, init);
    });
    await expect(restoreDriveFiles(args(db))).rejects.toThrow(TypeError);
    expect(db.present.size).toBe(4);

    vi.mocked(fetch).mockImplementation(calls);
    cloud.fetched.length = 0;
    expect(await restoreDriveFiles(args(db))).toMatchObject({
      restored: 2,
      present: 4,
    });
    expect(cloud.fetched).toEqual([blobKey(4), blobKey(5)]);
  });

  it('fetches a file once when somebody asks for the missing files meanwhile', async () => {
    const cloud = vault({ files: 3 });
    const release = cloud.hold('files');
    const db = database(3);
    const { files } = await restoreDrive({
      ...args(db),
      filesInBackground: true,
    });
    const repair = repairDriveFiles({ ...args(db), keyEpoch: 1 });

    release();
    expect(await files).toMatchObject({ restored: 3 });
    expect(await repair).toEqual({ recovered: 3, missing: 0 });
    expect(cloud.fetched.filter(key => key !== HISTORY)).toHaveLength(3);
  });
});
