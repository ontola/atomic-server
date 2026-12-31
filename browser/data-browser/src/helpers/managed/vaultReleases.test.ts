import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  JSCryptoProvider,
  Store,
  bytesToHex,
  core,
  server,
} from '@tomic/lib';
import { fetchPinnedReleases } from './vaultReleases';

const DRIVE = 'atomic:drive:releases';
const ID = 'release-1';
const ZIP = new Uint8Array([80, 75, 3, 4]);
const ORIGIN = 'https://node.example';

/** Not BLAKE3, but a different answer for different bytes. */
const hash = (data: Uint8Array) => {
  const out = new Uint8Array(32);
  data.forEach((byte, i) => (out[i % 32] ^= byte));

  return out;
};

const PACKAGE = bytesToHex(hash(ZIP));
const RELEASE = JSON.stringify({ package: PACKAGE });

/** A browser database holding one Installation, which pins {@link ID}. */
function fakeDb() {
  const files = new Map<string, Uint8Array>();
  const releases = new Map<string, string>();

  return {
    files,
    releases,
    query: vi.fn(async (query: { value: string; drive: string }) => ({
      subjects: ['did:ad:installation'],
      resources:
        query.value === server.classes.installation && query.drive === DRIVE
          ? [
              JSON.stringify({
                '@id': 'did:ad:installation',
                [core.properties.isA]: [server.classes.installation],
                [server.properties.releaseId]: ID,
              }),
            ]
          : [],
      count: 1,
    })),
    // Stands for the Rust importer, which leaves out a Release that does not
    // hash to its id (`a_fetched_release_is_checked_and_then_backed_up`).
    vaultImport: vi.fn(
      async (
        _key: Uint8Array,
        _epoch: number,
        _pseudonym: string,
        _lane: string,
        [{ sealed }]: { sealed: Uint8Array }[],
      ) => {
        for (const [id, json] of JSON.parse(new TextDecoder().decode(sealed)))
          if (json === RELEASE) releases.set(id, json);
      },
    ),
    vaultFileChunks: vi.fn(
      async () =>
        new Map<string, string[]>(
          [...releases.values()].map(json => [JSON.parse(json).package, []]),
        ),
    ),
    vaultBlobPresent: vi.fn(async (h: string) => files.has(h)),
    blake3Hash: vi.fn(async (data: Uint8Array) => hash(data)),
    putBlob: vi.fn(async (h: Uint8Array, data: Uint8Array) => {
      files.set(bytesToHex(h), data);
    }),
  };
}

const sealer =
  async () => (_k: Uint8Array, _e: number, r: Map<string, string>) =>
    new TextEncoder().encode(JSON.stringify([...r]));

async function storeWith(db: ReturnType<typeof fakeDb>) {
  const store = new Store({ serverUrl: ORIGIN, connect: false });
  const pair = await Agent.generateKeyPair();
  store.setAgent(
    new Agent(
      new JSCryptoProvider(pair.privateKey),
      `did:ad:agent:${pair.publicKey}`,
    ),
  );
  vi.spyOn(store, 'getClientDb').mockReturnValue(db as never);

  return store;
}

const serve = (json: () => Response, zip: () => Response) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async input =>
      String(input).endsWith('/zip') ? zip() : json(),
    );

const run = (store: Store) =>
  fetchPinnedReleases(store, DRIVE, undefined, sealer);

describe('fetchPinnedReleases', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('brings a pinned Release and its package into the database, once', async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    const fetched = serve(
      () => new Response(RELEASE),
      () => new Response(ZIP),
    );

    await run(store);
    await run(store);

    expect(fetched.mock.calls.map(([url]) => url)).toEqual([
      `${ORIGIN}/plugin-package/${ID}`,
      `${ORIGIN}/plugin-package/${ID}/zip`,
    ]);
    // A private Release is served to who may read the drive.
    expect(fetched.mock.calls[0][1]?.headers).toHaveProperty(
      'x-atomic-signature',
    );
    expect(db.releases.get(ID)).toBe(RELEASE);
    expect(db.files.get(PACKAGE)).toEqual(ZIP);
    // Never under the drive's own lane, or it would count as backed up.
    expect(db.vaultImport.mock.calls[0][2]).toBe('fetched-releases');
  });

  it('does not store a package with other content than the Release names', async () => {
    const db = fakeDb();
    serve(
      () => new Response(RELEASE),
      () => new Response(new Uint8Array([1])),
    );

    await run(await storeWith(db));

    expect(db.files.size).toBe(0);
  });

  it('does not ask for the package of a Release that was refused', async () => {
    const db = fakeDb();
    const fetched = serve(
      () => new Response(JSON.stringify({ package: PACKAGE, forged: true })),
      () => new Response(ZIP),
    );

    await run(await storeWith(db));

    expect(fetched).toHaveBeenCalledTimes(1);
    expect(db.files.size).toBe(0);
  });

  it('never fails the backup, and asks again after a network error', async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    const fetched = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('offline'));

    await run(store);
    expect(warn).toHaveBeenCalled();

    fetched.mockRestore();
    serve(
      () => new Response(RELEASE),
      () => new Response(ZIP),
    );
    await run(store);

    expect(db.files.get(PACKAGE)).toEqual(ZIP);
  });

  it('accepts a refusal for the rest of the tab, not a server error', async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    let status = 503;
    const fetched = serve(
      () => new Response(null, { status }),
      () => new Response(ZIP),
    );

    await run(store);
    status = 400;
    await run(store);
    await run(store);

    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it('asks nothing for a drive no server hosts', async () => {
    const db = fakeDb();
    const store = await storeWith(db);
    vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
    const fetched = vi.spyOn(globalThis, 'fetch');

    await run(store);

    expect(fetched).not.toHaveBeenCalled();
  });
});
