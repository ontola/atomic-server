import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pullDrive, restoreDrive, runVaultBackup } from './vault';

/**
 * Two installs of one drive on one Cloud Vault, through the real `vault.ts`.
 * The control plane and the database are small models that keep what decides
 * whether an edit survives: which lane holds it, what each install has read,
 * and what the control plane deletes on the word of a checkpoint. The rules
 * themselves are proven in Rust (`lib/src/vault/lane_tests.rs`).
 */

const PSEUDONYM = 'lanes';
const ORIGIN = 'https://control.test';
const prefix = `vault/${PSEUDONYM}`;
const packKey = (lane: string, n: number) =>
  `${prefix}/lanes/${lane}/seg-${String(n).padStart(6, '0')}.pack`;
const checkpointKey = (n: number) =>
  `${prefix}/checkpoints/ckpt-${String(n).padStart(6, '0')}.loro`;

type Coverage = Record<string, number>;
type Sealed = { edits: string[]; coverage?: Coverage };

const seal = (value: Sealed) => new TextEncoder().encode(JSON.stringify(value));
const open = (bytes: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(bytes)) as Sealed;

const segmentOf = (key: string) => {
  const match = /\/lanes\/([^/]+)\/seg-(\d+)/.exec(key);

  return match ? { lane: match[1], n: Number(match[2]) } : undefined;
};

const numberOf = (key: string) => Number(/ckpt-(\d+)/.exec(key)?.[1] ?? 0);

/** A control plane with its bucket, answering the calls `vault.ts` makes. */
function controlPlane() {
  const stored = new Map<string, Uint8Array>();
  const confirmed = new Set<string>();
  const published = new Map<number, Coverage>();
  const on = {
    full: false,
    beforeUpload: undefined as (() => void) | undefined,
  };
  const newest = () => Math.max(0, ...published.keys());

  const heads = () => {
    const lanes: Coverage = { ...published.get(newest()) };

    for (const key of confirmed) {
      const segment = segmentOf(key);
      if (segment)
        lanes[segment.lane] = Math.max(lanes[segment.lane] ?? 0, segment.n);
    }

    return lanes;
  };

  const answer = (path: string, body: Record<string, never>): unknown => {
    if (path.endsWith('/state')) {
      return {
        enrollment: { status: 'active', key_epoch: 1 },
        lanes: heads(),
        checkpoints: [...published].map(([checkpoint_n, coverage]) => ({
          checkpoint_n,
          coverage,
        })),
        confirmed_objects: confirmed.size,
      };
    }

    if (path.endsWith('/upload-urls')) {
      on.beforeUpload?.();
      on.beforeUpload = undefined;

      if (on.full) {
        return Response.json(
          { error: 'Cloud Vault quota exceeded' },
          { status: 402 },
        );
      }

      const objects = body.objects as {
        lane_device_pubkey: string;
        segment: number;
        checkpoint_n?: number;
      }[];

      return {
        uploads: objects.map(o => {
          const key = o.checkpoint_n
            ? checkpointKey(o.checkpoint_n)
            : packKey(o.lane_device_pubkey, o.segment);

          return {
            object_id: key,
            object_key: key,
            url: `${ORIGIN}/bucket/${key}`,
            headers: [],
            already_stored: confirmed.has(key),
          };
        }),
      };
    }

    if (path.endsWith('/confirm-upload')) {
      for (const { object_id } of body.confirmations as { object_id: string }[])
        confirmed.add(object_id);
    } else if (path.endsWith('/checkpoint')) {
      published.set(body.checkpoint_n, body.coverage);
    } else if (path.endsWith('/objects')) {
      return [...confirmed]
        .sort()
        .map(key => ({ object_id: key, object_key: key, kind: 'pack' }));
    } else if (path.endsWith('/download-urls')) {
      return {
        downloads: (body.object_ids as string[]).map(key => ({
          object_id: key,
          object_key: key,
          url: `${ORIGIN}/bucket/${key}`,
        })),
      };
    }

    return {};
  };

  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const path = String(input);

    if (path.startsWith(`${ORIGIN}/bucket/`)) {
      const key = path.slice(`${ORIGIN}/bucket/`.length);

      if (init?.method === 'PUT') {
        stored.set(key, init.body as Uint8Array<ArrayBuffer>);

        return new Response(null);
      }

      return new Response(stored.get(key) as Uint8Array<ArrayBuffer>);
    }

    const reply = answer(path, JSON.parse(String(init?.body ?? '{}')));

    return reply instanceof Response ? reply : Response.json(reply);
  });

  return {
    on,
    heads,
    /** What another install uploads and confirms. */
    store: (key: string, edits: string[]) => {
      stored.set(key, seal({ edits }));
      confirmed.add(key);
    },
    /** Delete what the newest checkpoint says it holds. */
    prune: () => {
      const coverage = published.get(newest()) ?? {};

      for (const key of [...confirmed]) {
        const segment = segmentOf(key);
        if (segment && segment.n <= (coverage[segment.lane] ?? 0))
          confirmed.delete(key);
      }
    },
    /** Every edit a new device gets back. */
    restorable: () =>
      new Set([...confirmed].flatMap(key => open(stored.get(key)!).edits)),
  };
}

type Data = {
  own?: { lane: string; segment: number };
  edits: Set<string>;
  shipped: Set<string>;
  imported: Coverage;
  checkpoint: number;
};

let lanesMade = 0;

/** One install: its database, and a pass as the app runs it. */
function install(
  data: Data = {
    edits: new Set(),
    shipped: new Set(),
    imported: {},
    checkpoint: 0,
  },
) {
  let parked: string[] = [];
  let parkedFull = false;
  let forceCheckpoint = false;
  const db = {
    // `begin_lane`, in short.
    vaultLane: (_pseudonym: string, heads: Coverage) => {
      const { own } = data;
      const head = own ? (heads[own.lane] ?? 0) : 0;
      if (own?.segment === head) return own;

      if (own && own.segment < head) {
        if (own.segment) data.imported[own.lane] = own.segment;
      } else {
        data.shipped.clear();
        data.imported = {};
        data.checkpoint = 0;
      }

      data.own = { lane: `lane${++lanesMade}`, segment: 0 };

      return data.own;
    },
    vaultExport: async (...args: unknown[]) => {
      const [lane, segment, n, hasCheckpoint] = args.slice(4) as [
        string,
        number,
        number,
        boolean,
      ];
      const full = !hasCheckpoint || forceCheckpoint;
      const edits = [...data.edits].filter(e => full || !data.shipped.has(e));
      const coverage = { ...data.imported };
      if (full && segment > 1) coverage[lane] = segment - 1;
      parked = edits;
      parkedFull = full;
      if (!edits.length) return null;

      return {
        objectKey: full ? checkpointKey(n) : packKey(lane, segment),
        sealed: seal({ edits, coverage }),
        kind: full ? ('checkpoint' as const) : ('pack' as const),
        resources: edits.length,
        unchanged: 0,
        tombstones: 0,
        coverage: full ? coverage : {},
      };
    },
    vaultCommitSegment: (_pseudonym: string, lane: string, segment: number) => {
      for (const edit of parked) data.shipped.add(edit);
      if (!parkedFull) data.own = { lane, segment };
    },
    vaultPullPlan: async (
      _pseudonym: string,
      own: string,
      heads: Coverage,
      keys: string[] = [],
      newest = 0,
    ) => ({
      behind:
        newest > data.checkpoint ||
        Object.entries(heads).some(
          ([lane, head]) => lane !== own && head > (data.imported[lane] ?? 0),
        ),
      objects: keys.filter(key => {
        const segment = segmentOf(key);

        return segment
          ? segment.lane !== own &&
              segment.n > (data.imported[segment.lane] ?? 0)
          : numberOf(key) > data.checkpoint;
      }),
    }),
    vaultImport: async (...args: unknown[]) => {
      for (const { objectKey, sealed } of args[4] as {
        objectKey: string;
        sealed: Uint8Array;
      }[]) {
        const { edits, coverage } = open(sealed);
        const segment = segmentOf(objectKey);

        for (const edit of edits) {
          data.edits.add(edit);
          data.shipped.add(edit);
        }

        if (segment) data.imported[segment.lane] = segment.n;
        else {
          data.checkpoint = numberOf(objectKey);

          for (const [lane, n] of Object.entries(coverage ?? {}))
            data.imported[lane] = Math.max(data.imported[lane] ?? 0, n);
        }
      }

      return {
        packsRead: 1,
        resourcesRestored: 1,
        tombstonesApplied: 0,
        objectsSkipped: 0,
        objectsUnreadable: 0,
      };
    },
  };

  const pass = {
    db,
    driveSubject: 'did:ad:drive',
    drivePseudonym: PSEUDONYM,
    driveKey: new Uint8Array(32).fill(7),
  };

  return {
    data,
    /** The data folder, copied to another computer. */
    copy: () => install(structuredClone(data)),
    write: (edit: string) => data.edits.add(edit),
    sync: async ({ checkpoint = false } = {}) => {
      forceCheckpoint = checkpoint;
      await pullDrive(pass);

      return runVaultBackup(pass);
    },
    restore: () =>
      restoreDrive({
        db,
        drivePseudonym: PSEUDONYM,
        driveKey: pass.driveKey,
      }),
  };
}

beforeEach(() => {
  vi.stubEnv('VITE_MANAGED_PORTAL_URL', ORIGIN);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const all = ['before', 'from A', 'from B'];

/** A computer that backed up, and a copy of its app data on another. */
async function copied() {
  const cloud = controlPlane();
  const a = install();
  a.write('first');
  await a.sync();
  a.write('before');
  await a.sync();

  return { cloud, a, b: a.copy() };
}

const restored = (cloud: ReturnType<typeof controlPlane>) =>
  [...cloud.restorable()].filter(edit => edit !== 'first').sort();

it.each([
  ['the original', true],
  ['the copy', false],
])(
  'keeps the edits of both computers when the app data was copied and %s writes first',
  async (_who, originalFirst) => {
    const { cloud, a, b } = await copied();
    a.write('from A');
    b.write('from B');
    const [first, second] = originalFirst ? [a, b] : [b, a];

    await first.sync();
    await second.sync({ checkpoint: true });
    cloud.prune();

    expect(restored(cloud)).toEqual(all);
    expect(a.data.own!.lane).not.toBe(b.data.own!.lane);
  },
);

it('takes another lane when a copy stores the same segment number first', async () => {
  const { cloud, b } = await copied();
  const { lane, segment } = b.data.own!;
  b.write('from B');
  // A confirms between B's read of the vault's state and B's upload.
  cloud.on.beforeUpload = () =>
    cloud.store(packKey(lane, segment + 1), ['from A']);

  await b.sync();
  expect(b.data.own!.lane).not.toBe(lane);
  await b.sync({ checkpoint: true });
  cloud.prune();

  expect(restored(cloud)).toEqual(all);
});

it('restores into a cleared database without taking over the old lane', async () => {
  const { cloud, a } = await copied();
  const cleared = install();

  await cleared.restore();
  cleared.write('from B');
  await cleared.sync();
  a.write('from A');
  await a.sync({ checkpoint: true });
  cloud.prune();

  expect(restored(cloud)).toEqual(all);
  expect(cleared.data.own!.lane).not.toBe(a.data.own!.lane);
});

it('still pulls when the account is full, and keeps the lane it took', async () => {
  const { cloud, a, b } = await copied();
  a.write('from A');
  await a.sync();
  b.write('from B');
  cloud.on.full = true;

  await expect(b.sync()).rejects.toThrow(/quota exceeded/);
  const { lane } = b.data.own!;
  expect([...b.data.edits]).toContain('from A');
  await expect(b.sync()).rejects.toThrow(/quota exceeded/);
  expect(b.data.own!.lane).toBe(lane);

  cloud.on.full = false;
  await b.sync();
  expect(restored(cloud)).toEqual(all);
});
