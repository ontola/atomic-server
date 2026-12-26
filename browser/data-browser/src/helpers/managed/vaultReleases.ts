// @wc-ignore-file
// (Wuchale: log strings only, nothing user-facing.)
import {
  bytesToHex,
  canonicalizeScheme,
  core,
  hexToBytes,
  pageDatabaseOf,
  server,
  signRequest,
  type Store,
} from '@tomic/react';
import { loadVaultKeyOps } from './vaultKeyOps';
import type { VaultCapableDb, VaultKeyOps } from './vault';

/**
 * The plugin Releases a drive's Installations pin, for a backup made in a
 * browser.
 *
 * An Installation names its Release by content hash; the Release itself is in
 * the release cache of the drive's server, and its package among that server's
 * files. A backup carries what this device holds (`pinned_releases` in
 * `lib/src/vault/sync.rs`), so without these a drive restored without that
 * server has apps that cannot open.
 */

const REQUEST_TIMEOUT_MS = 30_000;

/** The importer's own object layout; see {@link storeReleases}. */
const PSEUDONYM = 'fetched-releases';
const LANE = 'server';
const OBJECT_KEY = `vault/${PSEUDONYM}/lanes/${LANE}/seg-000001.pack`;

type SealReleases = NonNullable<VaultKeyOps['vaultSealReleases']>;

/** What this tab dealt with already, as `drive id`, by database. */
const settled = new WeakMap<object, Set<string>>();

/**
 * Put Releases (JSON by id) in the local database.
 *
 * They go in as a restore brings them: in a sealed object, which the importer
 * opens and checks against each id. One whose content is not what its id says
 * is left out. The key and pseudonym are throwaways, so nothing is recorded
 * about the drive's own vault.
 */
export async function storeReleases(
  db: Pick<VaultCapableDb, 'vaultImport'>,
  releases: Map<string, string>,
  seal: SealReleases,
): Promise<void> {
  const key = crypto.getRandomValues(new Uint8Array(32));

  await db.vaultImport(key, 1, PSEUDONYM, LANE, [
    { objectKey: OBJECT_KEY, sealed: seal(key, 1, releases) },
  ]);
}

/**
 * Before a backup: get the pinned Releases from the drive's server, once per
 * tab. Never throws: a Release that cannot be fetched now is left out of this
 * backup and asked for again before the next one.
 */
export async function fetchPinnedReleases(
  store: Store,
  driveSubject: string,
  signal?: AbortSignal,
  sealer: () => Promise<SealReleases | undefined> = async () =>
    (await loadVaultKeyOps()).vaultSealReleases,
): Promise<void> {
  const db = pageDatabaseOf(store);
  const agent = store.getAgent();
  // The desktop and Android apps have no ClientDb: their node holds the
  // Releases itself. A drive no server hosts keeps them as resources.
  if (!db || !agent || store.isUnhostedDrive(driveSubject)) return;

  const origin =
    store.getKnownDriveServer(driveSubject) ?? store.getServerUrl();
  const done = settled.get(db) ?? new Set<string>();
  settled.set(db, done);
  const entry = (id: string) => `${driveSubject} ${id}`;

  const get = async (path: string) => {
    const url = new URL(path, origin).href;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

    return fetch(url, {
      headers: await signRequest(url, agent, {}),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };

  /** A refusal stays one for this tab; a server in trouble is asked again. */
  const giveUpOn = (id: string, { status }: Response) => {
    if (status < 500) done.add(entry(id));
    console.warn(`[cloud-vault] plugin release ${id} not served (${status})`);
  };

  try {
    const { resources } = await db.query({
      property: core.properties.isA,
      value: server.classes.installation,
      drive: canonicalizeScheme(driveSubject),
      includeResources: true,
    });
    const pinned = new Set(
      resources
        .map(json => JSON.parse(json)[server.properties.releaseId])
        .filter(
          (id): id is string => typeof id === 'string' && !done.has(entry(id)),
        ),
    );
    const fetched = new Map<string, string>();

    for (const id of pinned) {
      const response = await get(`/plugin-package/${encodeURIComponent(id)}`);

      if (response.ok) fetched.set(id, await response.text());
      else giveUpOn(id, response);
    }

    const seal = fetched.size ? await sealer() : undefined;
    if (!seal) return;

    signal?.throwIfAborted();
    await storeReleases(db, fetched, seal);
    // Names the package of every Release that passed the check.
    const wanted = new Set(await db.vaultFileHashes(driveSubject));

    for (const [id, json] of fetched) {
      const hash: unknown = JSON.parse(json).package;

      if (
        typeof hash === 'string' &&
        wanted.has(hash) &&
        !(await db.vaultBlobPresent(hash))
      ) {
        const response = await get(
          `/plugin-package/${encodeURIComponent(id)}/zip`,
        );

        if (!response.ok) {
          giveUpOn(id, response);
          continue;
        }

        const zip = new Uint8Array(await response.arrayBuffer());
        signal?.throwIfAborted();

        if (bytesToHex(await db.blake3Hash(zip)) === hash)
          await db.putBlob(hexToBytes(hash), zip);
        else console.warn(`[cloud-vault] ${id} came with another package`);
      }

      done.add(entry(id));
    }
  } catch (error) {
    if (!signal?.aborted)
      console.warn('[cloud-vault] plugin releases not included yet', error);
  }
}
