/**
 * Packaged plugins in a drive no server hosts (`store.isUnhostedDrive`).
 *
 * On a server, a Release is published to the node and activating an
 * Installation gives it an agent. Without one the drive carries everything
 * itself: the view's source on a `Release` resource in the drive (so it syncs,
 * works offline and comes back with a Cloud Vault restore), and the agent's
 * address on the Installation. See `planning/app-marketplace.md`, decision 1.
 *
 * Only view-only packages: nothing here runs code outside the view's frame.
 */
import { Agent } from './agent.js';
import { Datatype } from './datatypes.js';
import { core } from './ontologies/core.js';
import { server } from './ontologies/server.js';
import type { Resource } from './resource.js';
import { readInstallationReview } from './plugin-install.js';
import { readZipEntries } from './read-zip.js';
import type { Store } from './store.js';
import { agentSubject } from './subject.js';
import type { JSONValue } from './value.js';

/** What a view-only package holds: its `plugin.json` and its one module. */
export interface ViewPackage {
  manifest: Record<string, JSONValue>;
  source: string;
}

/**
 * Permissions only code on a server can use. As the server's own check
 * (`SERVER_ONLY_PERMISSIONS` in `wasm.rs`), so the review never asks for a
 * right nothing would use.
 */
const SERVER_ONLY_PERMISSIONS = [
  'network',
  'storage',
  'full-drive-access',
  'extended-fuel',
  'extended-memory',
];

/** Reads a view-only package, or throws when it is anything else. */
export async function readViewPackage(bytes: Uint8Array): Promise<ViewPackage> {
  const files = await readZipEntries(bytes, [
    'plugin.json',
    'ui.js',
    'plugin.wasm',
  ]);

  if (files.has('plugin.wasm')) {
    throw new Error(
      'This package runs code on a server, so it needs a drive that is on one.',
    );
  }

  const manifestBytes = files.get('plugin.json');
  const sourceBytes = files.get('ui.js');

  if (!manifestBytes || !sourceBytes) {
    throw new Error('This package has no plugin.json or no ui.js.');
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  const manifest: unknown = JSON.parse(decoder.decode(manifestBytes));

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('The plugin.json of this package is not an object.');
  }

  const permissions = readInstallationReview({
    manifest: manifest as Record<string, JSONValue>,
  }).capabilities.map(capability => capability.title);
  const refused = SERVER_ONLY_PERMISSIONS.find(p => permissions.includes(p));

  if (refused) {
    throw new Error(
      `This package asks for '${refused}', which only works on a server, so it needs a drive that is on one.`,
    );
  }

  return {
    manifest: manifest as Record<string, JSONValue>,
    source: decoder.decode(sourceBytes),
  };
}

/** Stores the package as a `Release` resource in the drive. Returns its subject. */
export async function storeDeviceRelease(
  store: Store,
  options: { drive: string; id: string; version: string; pkg: ViewPackage },
): Promise<string> {
  const { drive, id, version, pkg } = options;
  const { name } = pkg.manifest;
  const release = await store.newResource({
    isA: server.classes.release,
    parent: drive,
    propVals: {
      [core.properties.name]: typeof name === 'string' ? name : 'plugin',
      [server.properties.runtime]: 'wasip2/1',
      [server.properties.world]: 'extension',
      [server.properties.manifest]: pkg.manifest,
      [server.properties.source]: pkg.source,
      [server.properties.releaseId]: id,
      [server.properties.version]: version,
    },
    // As for an Installation: built-in fields, so nothing has to be fetched.
    propDatatypes: {
      [core.properties.name]: Datatype.STRING,
      [server.properties.runtime]: Datatype.STRING,
      [server.properties.world]: Datatype.STRING,
      [server.properties.manifest]: Datatype.JSON,
      [server.properties.source]: Datatype.STRING,
      [server.properties.releaseId]: Datatype.STRING,
      [server.properties.version]: Datatype.STRING,
    },
  });
  await release.save();

  return release.subject;
}

/**
 * An address for an Installation nobody signs as. Its writes are signed by the
 * person using it (as for any app in such a drive), so the key is dropped. The
 * address is what a resource's `write` names to let the plugin write there,
 * and what an integration-proxy connection is delegated to: the proxy checks
 * the person's signature and that delegation, never a signature by this agent.
 */
export async function newDeviceAgent(): Promise<string> {
  const { publicKey } = await Agent.generateKeyPair();

  return agentSubject(publicKey);
}

/**
 * Throws when `app` is an Installation that is not `active`; anything else
 * runs. As the server's `suspended_status`: a missing or unknown status counts
 * as not active.
 */
export function requireActive(app: Pick<Resource, 'get' | 'hasClasses'>): void {
  if (!app.hasClasses(server.classes.installation)) return;
  const status = app.get(server.properties.installationStatus) ?? 'a draft';

  if (status !== 'active') {
    throw new Error(`This app is ${status}, not active, so it does not run.`);
  }
}

/**
 * Removes the Release an Installation in an unhosted drive pinned, once the
 * Installation is gone or pins another. Each has its own, so nothing else uses
 * it. Best effort: a leftover only takes space.
 */
export async function removeDeviceRelease(
  store: Pick<Store, 'getResource'>,
  release: unknown,
): Promise<void> {
  if (typeof release !== 'string' || !release) return;

  try {
    const resource = await store.getResource(release);

    if (resource.hasClasses(server.classes.release)) await resource.destroy();
  } catch (e) {
    console.warn('Could not remove the old Release', release, e);
  }
}

/** The view source of the Release an active Installation in an unhosted drive pins. */
export async function deviceReleaseSource(
  store: Pick<Store, 'getResource'>,
  installation: string,
): Promise<string | undefined> {
  requireActive(await store.getResource(installation));
  const release = await releaseOf(store, installation);
  const source = release?.get(server.properties.source);

  return typeof source === 'string' ? source : undefined;
}

/** The classes whose default view this Installation is: none unless active. */
export async function deviceViewClasses(
  store: Pick<Store, 'getResource'>,
  installation: string,
): Promise<string[]> {
  const resource = await store.getResource(installation);

  if (resource.get(server.properties.installationStatus) !== 'active')
    return [];

  const release = await releaseOf(store, installation);
  const manifest = release?.get(server.properties.manifest) as
    | { viewClasses?: unknown }
    | undefined;

  return Array.isArray(manifest?.viewClasses)
    ? manifest.viewClasses.filter((c): c is string => typeof c === 'string')
    : [];
}

async function releaseOf(
  store: Pick<Store, 'getResource'>,
  installation: string,
) {
  const subject = (await store.getResource(installation)).get(
    server.properties.release,
  );
  if (typeof subject !== 'string') return undefined;
  const release = await store.getResource(subject);

  return release.error ? undefined : release;
}
