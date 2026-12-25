import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { expect, it, vi } from 'vitest';
import {
  backupDrive,
  enrollVault,
  compactVaultBackup,
  restoreDrive,
  type VaultCapableDb,
} from './vault';

const LANE = '03'.repeat(32);

/** A database that writes `LANE` and has seen all the vault reports of it. */
const vaultLane: VaultCapableDb['vaultLane'] = (_drive, lanes) => ({
  lane: LANE,
  segment: lanes[LANE] ?? 0,
});

const prefix = 'vault/loopback';
const checkpoint = `${prefix}/checkpoints/ckpt-000001.loro`;
const delta = `${prefix}/lanes/lane/seg-000001.pack`;
const options = {
  driveSubject: 'did:ad:drive',
  drivePseudonym: 'loopback',
  driveKey: new Uint8Array(32).fill(7),
};
type Route = (
  req: IncomingMessage,
  body: Buffer,
  origin: string,
) => [number, unknown];

async function acrossHttp(route: Route, test: () => Promise<void>) {
  const calls: string[] = [];
  let origin = '';
  const server = createServer(async (req, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    calls.push(`${req.method} ${req.url}`);
    const [status, payload] = route(req, Buffer.concat(chunks), origin);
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

it('keeps the cursor and skips cleanup when publishing the checkpoint fails', async () => {
  const db: VaultCapableDb = {
    vaultExport: vi.fn(async () => ({
      objectKey: checkpoint,
      sealed: new Uint8Array([5, 6]),
      kind: 'checkpoint' as const,
      resources: 1,
      unchanged: 0,
      tombstones: 0,
      coverage: {},
    })),
    vaultImport: vi.fn(),
    vaultCommitSegment: vi.fn(),
    vaultLane,
    vaultPullPlan: vi.fn(),
  };
  let put: Buffer = Buffer.alloc(0);
  let cleanupBody: unknown;
  const calls = await acrossHttp(
    (req, body, origin) => {
      if (req.url?.endsWith('/upload-urls'))
        return [
          200,
          {
            uploads: [
              {
                object_id: 'checkpoint',
                object_key: checkpoint,
                url: `${origin}/blob`,
                headers: [],
                size_bytes: 2,
              },
            ],
          },
        ];

      if (req.url === '/blob') {
        put = body;

        return [200, {}];
      }

      if (req.url?.endsWith('/confirm-upload')) return [200, {}];
      if (req.url?.endsWith('/checkpoint'))
        return [500, { error: 'publication unavailable' }];

      if (req.url?.endsWith('/free-up')) {
        cleanupBody = JSON.parse(body.toString());

        return [200, { bytes_reclaimed: 500 }];
      }

      return [404, { error: 'unexpected route' }];
    },
    async () => {
      await expect(
        compactVaultBackup({
          drivePseudonym: options.drivePseudonym,
          includeUndoWindow: true,
          runBackup: ({ currentStateOnly }) =>
            backupDrive({
              ...options,
              devicePubkey: LANE,
              db,
              currentStateOnly,
              driveHasCheckpoint: false,
              segment: 1,
              checkpointN: 1,
              observedLanes: {},
            }),
        }),
      ).rejects.toThrow('publication unavailable');
    },
  );
  expect([...put]).toEqual([5, 6]);
  expect(db.vaultCommitSegment).not.toHaveBeenCalled();
  expect(cleanupBody).toBeUndefined();
  expect(calls.at(-1)).toMatch(/POST .*\/checkpoint$/);
  expect(calls.some(call => call.endsWith('/free-up'))).toBe(false);
});

it('takes the next checkpoint number when another device published this one first', async () => {
  const exported: number[] = [];
  const db: VaultCapableDb = {
    vaultExport: vi.fn(async (...args: unknown[]) => {
      const n = args[6] as number;
      exported.push(n);

      return {
        objectKey: `${prefix}/checkpoints/ckpt-00000${n}.loro`,
        sealed: new Uint8Array([n]),
        kind: 'checkpoint' as const,
        resources: 1,
        unchanged: 0,
        tombstones: 0,
        coverage: {},
      };
    }),
    vaultImport: vi.fn(),
    vaultCommitSegment: vi.fn(),
    vaultLane,
    vaultPullPlan: vi.fn(),
  };
  const published: number[] = [];
  await acrossHttp(
    (req, body, origin) => {
      if (req.url?.endsWith('/upload-urls')) {
        const n = JSON.parse(body.toString()).objects[0].checkpoint_n;

        return [
          200,
          {
            uploads: [
              {
                object_id: `checkpoint-${n}`,
                object_key: `${prefix}/checkpoints/ckpt-00000${n}.loro`,
                url: `${origin}/blob`,
                headers: [],
                size_bytes: 1,
              },
            ],
          },
        ];
      }

      if (req.url === '/blob') return [200, {}];
      if (req.url?.endsWith('/confirm-upload')) return [200, {}];

      if (req.url?.endsWith('/checkpoint')) {
        const n = JSON.parse(body.toString()).checkpoint_n;
        published.push(n);

        return n === 1
          ? [409, { error: 'checkpoint 1 already published for this drive' }]
          : [200, {}];
      }

      return [404, { error: 'unexpected route' }];
    },
    async () => {
      const outcome = await backupDrive({
        ...options,
        devicePubkey: LANE,
        db,
        driveHasCheckpoint: false,
        segment: 1,
        checkpointN: 1,
        observedLanes: {},
      });
      expect(outcome).toMatchObject({ status: 'backed-up' });
    },
  );
  expect(exported).toEqual([1, 2]);
  expect(published).toEqual([1, 2]);
  expect(db.vaultCommitSegment).toHaveBeenCalledTimes(1);
});

it('refreshes a stale listing before fetching recovery bytes', async () => {
  const db: VaultCapableDb = {
    vaultExport: vi.fn(),
    vaultImport: vi.fn(async () => ({
      packsRead: 1,
      resourcesRestored: 1,
      tombstonesApplied: 0,
      objectsSkipped: 0,
      objectsUnreadable: 0,
    })),
    vaultCommitSegment: vi.fn(),
    vaultLane,
    vaultPullPlan: vi.fn(),
  };
  let listings = 0;
  let downloads = 0;
  await acrossHttp(
    (req, body, origin) => {
      if (req.url?.endsWith('/state')) return [200, { lanes: {} }];

      if (req.url?.endsWith('/objects')) {
        listings++;
        const entries = [
          {
            object_id: 'checkpoint',
            object_key: checkpoint,
            kind: 'checkpoint',
          },
        ];
        if (listings === 1)
          entries.push({ object_id: 'delta', object_key: delta, kind: 'pack' });

        return [200, entries];
      }

      if (req.url?.endsWith('/download-urls')) {
        if (JSON.parse(body.toString()).object_ids.includes('delta'))
          return [404, { error: 'vault object delta not found' }];

        return [
          200,
          { downloads: [{ object_key: checkpoint, url: `${origin}/blob` }] },
        ];
      }

      if (req.url === '/blob') {
        downloads++;

        return [200, Buffer.from([8, 9])];
      }

      return [404, { error: 'unexpected route' }];
    },
    async () => {
      const restore = () =>
        restoreDrive({
          db,
          drivePseudonym: options.drivePseudonym,
          driveKey: options.driveKey,
        });
      await expect(restore()).resolves.toMatchObject({ packsRead: 1 });
      expect(listings).toBe(2);
      expect(downloads).toBe(1);
      expect(db.vaultImport).toHaveBeenCalledOnce();
      expect(db.vaultImport).toHaveBeenCalledWith(
        options.driveKey,
        1,
        options.drivePseudonym,
        LANE,
        [{ objectKey: checkpoint, sealed: new Uint8Array([8, 9]) }],
        // No drive was named, so the import is not held to one.
        undefined,
      );
    },
  );
});

it('sends explicit consent only for manual enrollment', async () => {
  const requests: Record<string, unknown>[] = [];
  await acrossHttp(
    (_req, body) => {
      requests.push(JSON.parse(body.toString()));

      return [200, { enrollment: {} }];
    },
    async () => {
      await enrollVault('atomic:drive', 'atomic:agent');
      await enrollVault(
        'atomic:drive',
        'atomic:agent',
        undefined,
        undefined,
        true,
      );
    },
  );
  expect(requests[0]).not.toHaveProperty('explicit');
  expect(requests[1]).toHaveProperty('explicit', true);
});
