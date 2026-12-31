import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VAULT_REQUEST_TIMEOUT_MS,
  VaultTimeoutError,
  forgetStuckPulls,
  pullDrive,
  runVaultBackup,
  withVaultLock,
  type RestoreOutcome,
  type VaultCapableDb,
} from './vault';

/**
 * Cloud Vault as a sync method, the network half: what a pull asks the control
 * plane for, and that two tabs never write the same segment. Requests cross a
 * real loopback socket; the database is a fake, because what bytes mean is
 * proven in Rust (`lib/src/vault/multi_device_tests.rs`).
 */

const PSEUDONYM = 'loopback';
const ME = 'aa'.repeat(32);

/** A database that writes `ME` and has seen all the vault reports of it. */
const vaultLane: VaultCapableDb['vaultLane'] = (_drive, lanes) => ({
  lane: ME,
  segment: lanes[ME] ?? 0,
});
const OTHER = 'bb'.repeat(32);
const prefix = `vault/${PSEUDONYM}`;
const segmentKey = (lane: string, n: number) =>
  `${prefix}/lanes/${lane}/seg-${String(n).padStart(6, '0')}.pack`;
const checkpointKey = (n: number) =>
  `${prefix}/checkpoints/ckpt-${String(n).padStart(6, '0')}.loro`;

const enrollment = {
  id: '1',
  drive_subject: 'did:ad:drive',
  drive_pseudonym: PSEUDONYM,
  status: 'active',
  used_bytes: 0,
  quota_bytes: 1000,
  last_backup_at: null,
  key_epoch: 1,
};

type Route = (
  req: IncomingMessage,
  body: Buffer,
  origin: string,
) => [number, unknown] | Promise<[number, unknown]>;

async function acrossHttp(route: Route, test: () => Promise<void>) {
  const calls: string[] = [];
  let origin = '';
  const server = createServer(async (req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push(`${req.method} ${req.url?.split('/').pop()}`);
    const [status, payload] = await route(req, Buffer.concat(chunks), origin);
    res.writeHead(status, {
      'Content-Type': Buffer.isBuffer(payload)
        ? 'application/octet-stream'
        : 'application/json',
    });
    res.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No socket address');
  origin = `http://127.0.0.1:${address.port}`;
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', origin);

  try {
    await test();

    return calls;
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

/** A vault holding `keys`, served the way the control plane serves one. */
function vaultRoutes(
  keys: string[],
  lanes: Record<string, number>,
  extraState: Record<string, unknown> = {},
): Route {
  return (req, _body, origin) => {
    const url = req.url ?? '';

    if (url.endsWith('/state')) {
      return [
        200,
        {
          enrollment,
          lanes,
          checkpoints: keys
            .filter(key => key.endsWith('.loro'))
            .map(key => ({
              checkpoint_n: Number(key.match(/ckpt-(\d+)/)?.[1]),
              coverage: {},
              checkpoint_object_id: key,
              created_at: 0,
            })),
          pending_uploads: 0,
          confirmed_objects: keys.length,
          ...extraState,
        },
      ];
    }

    if (url.endsWith('/objects')) {
      return [
        200,
        keys.map(key => ({
          object_id: key,
          object_key: key,
          kind: key.endsWith('.loro') ? 'checkpoint' : 'pack',
          size_bytes: 1,
          key_epoch: 1,
          lane_device_pubkey: null,
          segment: null,
        })),
      ];
    }

    if (url.endsWith('/download-urls')) {
      const { object_ids } = JSON.parse(_body.toString()) as {
        object_ids: string[];
      };

      return [
        200,
        {
          downloads: object_ids.map(id => ({
            object_id: id,
            object_key: id,
            url: `${origin}/body/${encodeURIComponent(id)}`,
          })),
        },
      ];
    }

    if (url.startsWith('/body/')) {
      return [200, Buffer.from(decodeURIComponent(url.slice('/body/'.length)))];
    }

    return [404, { error: 'unexpected route' }];
  };
}

/**
 * A database whose download cursor is `imported`: the plan is every listed
 * segment of another lane above it, like `plan_pull` on an unbroken chain.
 */
function pullingDb(imported: Record<string, number>) {
  const laneOf = (key: string) => key.split('/lanes/')[1]?.split('/')[0];
  const segmentOf = (key: string) => Number(key.match(/seg-(\d+)/)?.[1] ?? 0);
  const imports: string[][] = [];
  const db = {
    vaultExport: vi.fn(async () => null),
    vaultCommitSegment: vi.fn(),
    vaultLane,
    vaultPullPlan: vi.fn(
      async (
        _pseudonym: string,
        device: string,
        heads: Record<string, number>,
        keys: string[] = [],
      ) => ({
        behind: Object.entries(heads).some(
          ([lane, head]) => lane !== device && head > (imported[lane] ?? 0),
        ),
        objects: keys.filter(key => {
          const lane = laneOf(key);

          return (
            !!lane && lane !== device && segmentOf(key) > (imported[lane] ?? 0)
          );
        }),
        anchor: null,
      }),
    ),
    vaultImport: vi.fn(
      async (
        _key: Uint8Array,
        _epoch: number,
        _pseudonym: string,
        _device: string,
        objects: { objectKey: string; sealed: Uint8Array }[],
        _driveSubject?: string,
      ): Promise<RestoreOutcome> => {
        imports.push(objects.map(o => o.objectKey));

        for (const { objectKey, sealed } of objects) {
          // The body that was downloaded is this object's own.
          expect(new TextDecoder().decode(sealed)).toBe(objectKey);
          const lane = laneOf(objectKey);
          if (lane) imported[lane] = segmentOf(objectKey);
        }

        return {
          packsRead: objects.length,
          resourcesRestored: objects.length,
          tombstonesApplied: 0,
          objectsSkipped: 0,
          objectsUnreadable: 0,
          changedSubjects: objects.map(o => `did:ad:changed-by:${o.objectKey}`),
          removedSubjects: [],
        };
      },
    ),
  } satisfies VaultCapableDb;

  return { db, imports };
}

const DRIVE = 'did:ad:pulleddrive';

const pullArgs = {
  driveSubject: DRIVE,
  drivePseudonym: PSEUDONYM,
  driveKey: new Uint8Array(32).fill(7),
  driveKeyEpoch: 1,
};

afterEach(() => {
  forgetStuckPulls();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('pullDrive', () => {
  it('costs one request and no download when no other device wrote', async () => {
    const keys = [
      checkpointKey(1),
      segmentKey(ME, 1),
      segmentKey(ME, 2),
      segmentKey(OTHER, 1),
    ];
    const { db } = pullingDb({ [OTHER]: 1 });
    let outcome: Awaited<ReturnType<typeof pullDrive>> | undefined;

    const calls = await acrossHttp(
      vaultRoutes(keys, { [ME]: 2, [OTHER]: 1 }),
      async () => {
        outcome = await pullDrive({ ...pullArgs, db });
      },
    );

    expect(calls).toEqual(['GET state']);
    expect(outcome).toEqual({
      status: 'up-to-date',
      objects: 0,
      changedSubjects: [],
      removedSubjects: [],
      replacedSubjects: [],
      // The answer to that one request, for the backup that follows.
      state: expect.objectContaining({ lanes: { [ME]: 2, [OTHER]: 1 } }),
    });
    expect(db.vaultImport).not.toHaveBeenCalled();
  });

  it('downloads only the segments above the cursor, from other lanes', async () => {
    const keys = [
      checkpointKey(1),
      segmentKey(ME, 1),
      segmentKey(OTHER, 1),
      segmentKey(OTHER, 2),
      segmentKey(OTHER, 3),
    ];
    const { db, imports } = pullingDb({ [OTHER]: 1 });
    let outcome: Awaited<ReturnType<typeof pullDrive>> | undefined;

    const calls = await acrossHttp(
      vaultRoutes(keys, { [ME]: 1, [OTHER]: 3 }),
      async () => {
        outcome = await pullDrive({ ...pullArgs, db });
      },
    );

    expect(imports).toEqual([[segmentKey(OTHER, 2), segmentKey(OTHER, 3)]]);
    // Held to the drive it pulls, like a restore: entries outside it are left out.
    expect(db.vaultImport).toHaveBeenCalledWith(
      pullArgs.driveKey,
      1,
      PSEUDONYM,
      ME,
      expect.any(Array),
      DRIVE,
    );
    // One state read, one listing, one signing request, the two bodies.
    expect(calls.slice(0, 3)).toEqual([
      'GET state',
      'GET objects',
      'POST download-urls',
    ]);
    expect(calls).toHaveLength(5);
    expect(outcome?.status).toBe('pulled');
    expect(outcome?.objects).toBe(2);
    expect(outcome?.changedSubjects).toHaveLength(2);
  });

  it('hands the older checkpoints the control plane keeps to the plan', async () => {
    // A catch-up: nothing moved, and `plan_pull` picks checkpoint 3, which
    // this device does not hold, because the state says it is kept.
    const keys = [checkpointKey(3), checkpointKey(4)];
    const asked: (number[] | undefined)[] = [];
    const imported: string[][] = [];
    let held = false;
    const db = {
      vaultExport: vi.fn(async () => null),
      vaultCommitSegment: vi.fn(),
      vaultLane,
      vaultPullPlan: vi.fn(
        async (
          _p: string,
          _d: string,
          _heads: Record<string, number>,
          _listed: string[] = [],
          _published?: number,
          unsuperseded?: number[],
        ) => {
          asked.push(unsuperseded);
          const catchUp =
            !held && unsuperseded?.includes(3) ? checkpointKey(3) : undefined;

          return {
            behind: !!catchUp,
            objects: catchUp ? [catchUp] : [],
            anchor: catchUp ?? null,
          };
        },
      ),
      vaultImport: vi.fn(
        async (
          _k: Uint8Array,
          _e: number,
          _p: string,
          _d: string,
          objects: { objectKey: string }[],
        ) => {
          imported.push(objects.map(o => o.objectKey));
          held = true;

          return {
            packsRead: 1,
            resourcesRestored: 1,
            tombstonesApplied: 0,
            objectsSkipped: 0,
            objectsUnreadable: 0,
            changedSubjects: [],
            removedSubjects: [],
          };
        },
      ),
    } satisfies VaultCapableDb;
    let outcome: Awaited<ReturnType<typeof pullDrive>> | undefined;

    await acrossHttp(
      vaultRoutes(keys, {}, { unsuperseded_checkpoints: [3] }),
      async () => {
        outcome = await pullDrive({ ...pullArgs, db });
      },
    );

    expect(asked[0]).toEqual([3]);
    expect(asked[1]).toEqual([3]);
    expect(imported).toEqual([[checkpointKey(3)]]);
    expect(outcome?.status).toBe('pulled');
  });

  it('fetches a checkpoint another device published, once, though no lane moved', async () => {
    // A checkpoint pass writes no segment: OTHER's lane head is where this
    // device left it, and the edits are in checkpoint 4 only.
    const keys = [checkpointKey(3), checkpointKey(4), segmentKey(OTHER, 1)];
    let applied = 3;
    const asked: [number, number | undefined][] = [];
    const db = {
      vaultExport: vi.fn(async () => null),
      vaultCommitSegment: vi.fn(),
      // As `plan_pull`: without a listing the published number decides, with
      // one the newest listed checkpoint above the applied one is fetched.
      vaultLane,
      vaultPullPlan: vi.fn(
        async (
          _p: string,
          _d: string,
          _heads: Record<string, number>,
          listed: string[] = [],
          published?: number,
        ) => {
          asked.push([listed.length, published]);
          const anchor =
            listed.length && applied < 4 ? checkpointKey(4) : undefined;

          return {
            behind: listed.length ? !!anchor : (published ?? 0) > applied,
            objects: anchor ? [anchor] : [],
            anchor: anchor ?? null,
          };
        },
      ),
      vaultImport: vi.fn(
        async (
          _k: Uint8Array,
          _e: number,
          _p: string,
          _d: string,
          objects: { objectKey: string }[],
        ) => {
          if (objects.some(o => o.objectKey === checkpointKey(4))) applied = 4;

          return {
            packsRead: objects.length,
            resourcesRestored: 1,
            tombstonesApplied: 0,
            objectsSkipped: 0,
            objectsUnreadable: 0,
            changedSubjects: ['did:ad:note'],
            removedSubjects: [],
          };
        },
      ),
    } satisfies VaultCapableDb;
    const outcomes: Awaited<ReturnType<typeof pullDrive>>[] = [];

    const calls = await acrossHttp(
      vaultRoutes(keys, { [OTHER]: 1 }),
      async () => {
        outcomes.push(await pullDrive({ ...pullArgs, db }));
        outcomes.push(await pullDrive({ ...pullArgs, db }));
      },
    );

    // The state's own checkpoint list is what told the first, listing-free
    // question that there is something new.
    expect(asked[0]).toEqual([0, 4]);
    expect(
      vi
        .mocked(db.vaultImport)
        .mock.calls.map(call =>
          (call[4] as { objectKey: string }[]).map(o => o.objectKey),
        ),
    ).toEqual([[checkpointKey(4)]]);
    expect(outcomes[0].status).toBe('pulled');
    expect(outcomes[0].changedSubjects).toEqual(['did:ad:note']);
    // State, listing, signing request, the one body; then the second pull is
    // one state read and nothing else.
    expect(calls).toEqual([
      'GET state',
      'GET objects',
      'POST download-urls',
      `GET ${encodeURIComponent(checkpointKey(4))}`,
      'GET state',
    ]);
    expect(outcomes[1].status).toBe('up-to-date');
    expect(outcomes[1].objects).toBe(0);
  });

  it('reports a pull that stays incomplete, and does not repeat it for the same vault state', async () => {
    const keys = [segmentKey(OTHER, 2)];
    const db = {
      vaultExport: vi.fn(async () => null),
      vaultCommitSegment: vi.fn(),
      vaultLane,
      vaultPullPlan: vi.fn(async () => ({
        behind: true,
        objects: [segmentKey(OTHER, 2)],
        anchor: null,
      })),
      vaultImport: vi.fn(async () => ({
        packsRead: 1,
        resourcesRestored: 0,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 1,
        changedSubjects: [],
        removedSubjects: [],
      })),
    } satisfies VaultCapableDb;
    const outcomes: string[] = [];

    const calls = await acrossHttp(
      vaultRoutes(keys, { [OTHER]: 2 }),
      async () => {
        outcomes.push((await pullDrive({ ...pullArgs, db })).status);
        outcomes.push((await pullDrive({ ...pullArgs, db })).status);
      },
    );

    // Never "pulled" or "up-to-date" while history is missing.
    expect(outcomes).toEqual(['partial', 'partial']);
    expect(db.vaultImport).toHaveBeenCalledTimes(1);
    // The second pull read the state and stopped there.
    expect(calls.filter(call => call === 'GET state')).toHaveLength(2);
    expect(calls.filter(call => call === 'GET objects')).toHaveLength(1);
  });

  it('reports completed changes when a later batch temporarily fails', async () => {
    const keys = Array.from({ length: 17 }, (_, i) => segmentKey(OTHER, i + 1));
    const cursor: Record<string, number> = {};
    const { db, imports } = pullingDb(cursor);
    const original = db.vaultImport.getMockImplementation()!;
    db.vaultImport.mockImplementationOnce(async (...args) => ({
      ...(await original(...args)),
      removedSubjects: ['did:ad:deleted'],
    }));
    const routes = vaultRoutes(keys, { [OTHER]: 17 });
    let fail = true;

    await acrossHttp(
      async (request, body, origin) => {
        if (fail && request.url === '/body/' + encodeURIComponent(keys[16])) {
          fail = false;

          return [503, { error: 'temporarily unavailable' }];
        }

        return routes(request, body, origin);
      },
      async () => {
        const partial = await pullDrive({ ...pullArgs, db });
        expect(partial).toMatchObject({
          status: 'partial',
          objects: 16,
          changedSubjects: keys
            .slice(0, 16)
            .map(key => `did:ad:changed-by:${key}`),
          removedSubjects: ['did:ad:deleted'],
        });
        expect(cursor[OTHER]).toBe(16);
        const retry = await pullDrive({ ...pullArgs, db });
        expect(retry.status).toBe('pulled');
        expect(retry.changedSubjects).toEqual([
          `did:ad:changed-by:${keys[16]}`,
        ]);
        expect(imports).toEqual([keys.slice(0, 16), keys.slice(16)]);
      },
    );
  });

  it('reports a subject deleted by one batch and stored again by the next as replaced', async () => {
    const keys = Array.from({ length: 17 }, (_, i) => segmentKey(OTHER, i + 1));
    const cursor: Record<string, number> = {};
    const { db } = pullingDb(cursor);
    const original = db.vaultImport.getMockImplementation()!;
    db.vaultImport
      .mockImplementationOnce(async (...args) => ({
        ...(await original(...args)),
        changedSubjects: ['did:ad:remade-in-batch', 'did:ad:other'],
        removedSubjects: ['did:ad:remade'],
        replacedSubjects: ['did:ad:remade-in-batch'],
      }))
      .mockImplementationOnce(async (...args) => ({
        ...(await original(...args)),
        changedSubjects: ['did:ad:remade', 'did:ad:other'],
        removedSubjects: [],
      }));
    const routes = vaultRoutes(keys, { [OTHER]: 17 });

    await acrossHttp(routes, async () => {
      const outcome = await pullDrive({ ...pullArgs, db });
      expect(outcome.status).toBe('pulled');
      expect(outcome.removedSubjects).toEqual([]);
      expect([...outcome.replacedSubjects].sort()).toEqual([
        'did:ad:remade',
        'did:ad:remade-in-batch',
      ]);
    });
  });

  it.each(['elapsed backoff', 'new key epoch'])(
    'retries a repaired object with unchanged lane heads after %s',
    async retryTrigger => {
      const keys = [segmentKey(OTHER, 1)];
      const cursor: Record<string, number> = {};
      const { db } = pullingDb(cursor);
      const original = db.vaultImport.getMockImplementation()!;
      db.vaultImport.mockImplementation(async (...args) => {
        if (
          new TextDecoder().decode(args[4][0].sealed) === 'temporarily corrupt'
        ) {
          return {
            packsRead: 0,
            resourcesRestored: 0,
            tombstonesApplied: 0,
            objectsSkipped: 0,
            objectsUnreadable: 1,
            changedSubjects: [],
            removedSubjects: [],
          };
        }

        return original(...args);
      });
      let keyEpoch = 1;
      const routes = vaultRoutes(keys, { [OTHER]: 1 });
      let corrupt = true;
      let now = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => now);

      const calls = await acrossHttp(
        async (request, body, origin) => {
          if (corrupt && request.url?.startsWith('/body/')) {
            return [200, Buffer.from('temporarily corrupt')];
          }

          if (request.url?.endsWith('/state') && keyEpoch > 1) {
            const [status, response] = await routes(request, body, origin);

            return [
              status,
              {
                ...(response as object),
                enrollment: { ...enrollment, key_epoch: keyEpoch },
              },
            ];
          }

          return routes(request, body, origin);
        },
        async () => {
          expect((await pullDrive({ ...pullArgs, db })).status).toBe('partial');
          corrupt = false;
          expect((await pullDrive({ ...pullArgs, db })).status).toBe('partial');
          expect(cursor[OTHER]).toBeUndefined();
          expect(db.vaultImport).toHaveBeenCalledOnce();
          const refreshDriveKey = vi.fn(async () => ({
            driveKey: pullArgs.driveKey,
            keyEpoch,
          }));

          if (retryTrigger === 'new key epoch') keyEpoch = 2;
          else now += 60_001;

          expect(
            (await pullDrive({ ...pullArgs, db, refreshDriveKey })).status,
          ).toBe('pulled');
          expect(refreshDriveKey).toHaveBeenCalledTimes(keyEpoch === 2 ? 1 : 0);
          expect(cursor[OTHER]).toBe(1);
        },
      );

      expect(calls.filter(call => call === 'GET state')).toHaveLength(3);
      expect(calls.filter(call => call === 'GET objects')).toHaveLength(2);
    },
  );

  it('does not report completed batches to a different account', async () => {
    const keys = Array.from({ length: 17 }, (_, i) => segmentKey(OTHER, i + 1));
    const cursor: Record<string, number> = {};
    const { db } = pullingDb(cursor);
    const routes = vaultRoutes(keys, { [OTHER]: 17 });
    const abort = new AbortController();
    const beforeImport = vi.fn(() => {
      if (cursor[OTHER] === 16) abort.abort();
    });

    await acrossHttp(
      async (request, body, origin) => {
        if (request.url === '/body/' + encodeURIComponent(keys[16])) {
          return [503, { error: 'temporarily unavailable' }];
        }

        return routes(request, body, origin);
      },
      async () => {
        await expect(
          pullDrive({
            ...pullArgs,
            db,
            signal: abort.signal,
            beforeImport,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      },
    );

    expect(db.vaultImport).toHaveBeenCalledOnce();
    expect(beforeImport).toHaveBeenCalledTimes(2);
  });
});

/** `navigator.locks` for one origin: holders of a name run one after another. */
function fakeLocks() {
  const tails = new Map<string, Promise<unknown>>();

  return {
    request: vi.fn(
      (name: string, options: unknown, work?: () => Promise<unknown>) => {
        const run = (tails.get(name) ?? Promise.resolve()).then(() =>
          (work ?? (options as () => Promise<unknown>))(),
        );
        tails.set(
          name,
          run.catch(() => undefined),
        );

        return run;
      },
    ),
  };
}

describe('one Cloud Vault writer per drive across tabs', () => {
  /**
   * Two tabs are two copies of the module (each has its own in-flight map)
   * over one database and one control plane. Each backs up at the same moment.
   */
  async function twoTabsBackUp() {
    const lanes: Record<string, number> = {};
    // The row both tabs share: heads read outside the lock would not match it.
    const own = { lane: ME, segment: 0 };
    const events: string[] = [];

    const route: Route = async (req, body, origin) => {
      const url = req.url ?? '';

      if (url.endsWith('/state')) {
        return [
          200,
          {
            enrollment,
            lanes: { ...lanes },
            checkpoints: [{ checkpoint_n: 1 }],
            pending_uploads: 0,
            confirmed_objects: 1,
          },
        ];
      }

      if (url.endsWith('/upload-urls')) {
        const { objects } = JSON.parse(body.toString()) as {
          objects: { segment: number }[];
        };
        const key = segmentKey(ME, objects[0].segment);

        return [
          200,
          {
            uploads: [
              {
                object_id: key,
                object_key: key,
                url: `${origin}/put/${objects[0].segment}`,
                method: 'PUT',
                headers: [],
                size_bytes: 2,
              },
            ],
          },
        ];
      }

      if (url.startsWith('/put/')) {
        // Storage is slower than the control plane, which is what lets a
        // second writer get in between.
        await new Promise(resolve => setTimeout(resolve, 20));
        events.push(`put ${url.slice('/put/'.length)}`);

        return [200, {}];
      }

      if (url.endsWith('/confirm-upload')) {
        lanes[ME] = (lanes[ME] ?? 0) + 1;

        return [200, {}];
      }

      return [404, { error: `unexpected route ${url}` }];
    };

    const tab = async (name: string) => {
      vi.resetModules();
      const vault = await import('./vault');
      const db: VaultCapableDb = {
        vaultLane: (_drive, heads) =>
          (heads[ME] ?? 0) === own.segment
            ? { ...own }
            : { lane: OTHER, segment: 0 },
        vaultPullPlan: vi.fn(),
        vaultExport: vi.fn(async (...args: unknown[]) => {
          const segment = args[5] as number;
          events.push(`${name} exports segment ${segment}`);

          return {
            objectKey: segmentKey(ME, segment),
            sealed: new Uint8Array([1, 2]),
            kind: 'pack' as const,
            resources: 1,
            unchanged: 0,
            tombstones: 0,
            coverage: {},
          };
        }),
        vaultImport: vi.fn(),
        vaultCommitSegment: vi.fn(async (_p, _d, segment) => {
          own.segment = segment;
          events.push(`${name} commits segment ${segment}`);
        }),
      };

      return () =>
        vault.runVaultBackup({
          db,
          driveSubject: 'did:ad:drive',
          drivePseudonym: PSEUDONYM,
          driveKey: new Uint8Array(32).fill(7),
          driveKeyEpoch: 1,
        });
    };

    const first = await tab('tab 1');
    const second = await tab('tab 2');

    await acrossHttp(route, async () => {
      await Promise.all([first(), second()]);
    });

    return events;
  }

  it('lets the second tab write only after the first is done, at the next segment', async () => {
    vi.stubGlobal('navigator', { locks: fakeLocks() });

    expect(await twoTabsBackUp()).toEqual([
      'tab 1 exports segment 1',
      'put 1',
      'tab 1 commits segment 1',
      'tab 2 exports segment 2',
      'put 2',
      'tab 2 commits segment 2',
    ]);
  });

  it('is what keeps them apart: without the lock both write segment 1', async () => {
    vi.stubGlobal('navigator', {});

    const events = await twoTabsBackUp();

    expect(events.filter(event => event.includes('exports'))).toEqual([
      'tab 1 exports segment 1',
      'tab 2 exports segment 1',
    ]);
  });

  it('holds one lock per drive, for a pull as well as a backup', async () => {
    const locks = fakeLocks();
    vi.stubGlobal('navigator', { locks });
    const { db } = pullingDb({});

    await acrossHttp(vaultRoutes([], {}), async () => {
      await pullDrive({ ...pullArgs, db });
      await runVaultBackup({
        ...pullArgs,
        db,
        driveSubject: 'did:ad:drive',
      });
    });

    expect(locks.request.mock.calls.map(call => call[0])).toEqual([
      `atomic-cloud-vault:${PSEUDONYM}`,
      `atomic-cloud-vault:${PSEUDONYM}`,
    ]);
  });

  it('reads the vault state once when a pull and the backup after it share a hold', async () => {
    const locks = fakeLocks();
    vi.stubGlobal('navigator', { locks });
    const { db } = pullingDb({});

    const calls = await acrossHttp(vaultRoutes([], {}), async () => {
      await withVaultLock(PSEUDONYM, undefined, async lock => {
        const pulled = await pullDrive({ ...pullArgs, db, lock });
        expect(pulled.state?.enrollment.drive_pseudonym).toBe(PSEUDONYM);
        await runVaultBackup({
          ...pullArgs,
          db,
          driveSubject: 'did:ad:drive',
          lock,
          state: pulled.state,
        });
      });
    });

    expect(calls).toEqual(['GET state']);
    expect(db.vaultExport).toHaveBeenCalledTimes(1);
    expect(locks.request).toHaveBeenCalledTimes(1);
  });

  it('asks for the state again when the backup does not hold the lock the pull had', async () => {
    vi.stubGlobal('navigator', { locks: fakeLocks() });
    const { db } = pullingDb({});

    const calls = await acrossHttp(vaultRoutes([], {}), async () => {
      let released: Parameters<Parameters<typeof withVaultLock>[2]>[0];
      const pulled = await withVaultLock(PSEUDONYM, undefined, lock => {
        released = lock;

        return pullDrive({ ...pullArgs, db, lock });
      });
      // Another tab may have written this lane's next segment since.
      await runVaultBackup({
        ...pullArgs,
        db,
        driveSubject: 'did:ad:drive',
        lock: released!,
        state: pulled.state,
      });
    });

    expect(calls).toEqual(['GET state', 'GET state']);
  });

  it('fails a pass whose request never answers, and lets the next caller in', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { locks: fakeLocks() });
    vi.stubEnv('VITE_MANAGED_PORTAL_URL', 'https://vault.test');
    let stateRequests = 0;
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toMatch(/\/state$/);
        signals.push(init?.signal);

        // The first request hangs, and does not even react to its signal.
        if (stateRequests++ === 0)
          return new Promise<Response>(() => undefined);

        return Promise.resolve(
          Response.json({
            enrollment,
            lanes: {},
            checkpoints: [],
            pending_uploads: 0,
            confirmed_objects: 0,
          }),
        );
      }),
    );
    const { db } = pullingDb({});

    const hung = pullDrive({ ...pullArgs, db }).then(
      () => 'synced',
      (error: unknown) => error,
    );
    // Another tab, or this one's next pass: queued behind the same lock.
    let secondDone = false;
    const second = pullDrive({ ...pullArgs, db }).finally(() => {
      secondDone = true;
    });

    await vi.advanceTimersByTimeAsync(VAULT_REQUEST_TIMEOUT_MS - 1);
    expect(secondDone).toBe(false);
    expect(stateRequests).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    // A failure, never a pass that looks as if it synced.
    expect(await hung).toBeInstanceOf(VaultTimeoutError);
    expect(signals[0]?.aborted).toBe(true);
    expect((await second).status).toBe('up-to-date');
    expect(stateRequests).toBe(2);
  });

  it('runs the work as it is where Web Locks are missing', async () => {
    vi.stubGlobal('navigator', {});

    expect(await withVaultLock(PSEUDONYM, undefined, async () => 'ran')).toBe(
      'ran',
    );
  });

  it('stops waiting for the lock when the pass is cancelled', async () => {
    const request = vi.fn(
      (_name: string, options: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () =>
            reject(options.signal?.reason),
          );
        }),
    );
    vi.stubGlobal('navigator', { locks: { request } });
    const controller = new AbortController();
    const waiting = withVaultLock(PSEUDONYM, controller.signal, async () => 1);

    controller.abort(new Error('cancelled'));

    await expect(waiting).rejects.toThrow('cancelled');
  });
});
