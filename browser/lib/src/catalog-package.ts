import type { JSONValue } from './value.js';
import type { Store } from './store.js';
import {
  catalogAppProperties,
  recordCatalogProvenance,
  resolveModuleUrl,
  setCatalogProvenance,
  subresourceIntegrity,
} from './catalog-app.js';
import {
  installRelease,
  publishZipRelease,
  readInstallationReview,
  setInstallationRelease,
  type InstallationReview,
  type PublishedRelease,
  type ReleaseReference,
} from './plugin-install.js';
import {
  newDeviceAgent,
  readViewPackage,
  removeDeviceRelease,
  storeDeviceRelease,
  type ViewPackage,
} from './device-package.js';
import { server } from './ontologies/server.js';

/**
 * Packaged plugins published in a plugin catalog (ontola/atomic-plugins
 * `integrations/catalog.json`), installed as Installations of one Release.
 *
 * A drive app entry (`catalog-app.ts`) names one ES module, and every install
 * stores its own copy of that source. A package entry names a plugin zip
 * (`plugin.json`, `ui.js`, maybe `plugin.wasm`) for exactly one version, and
 * the Subresource Integrity hash of its bytes. Installing downloads the zip,
 * refuses it unless the hash matches, and publishes it to the node as a
 * Release. The Release id is the hash of the zip, so every Installation of
 * the same version on a node shares that one Release.
 *
 * Publishing and installing are separate steps on purpose: between them the
 * person reviews what the package asks for (`readInstallationReview`), and
 * the grants they approve go into the Installation.
 */

const CATALOG = 'https://atomicdata.dev/integrations/properties/';

/** The catalog's vocabulary for a package entry. */
export const catalogPackageProperties = {
  shortname: catalogAppProperties.shortname,
  name: catalogAppProperties.name,
  description: catalogAppProperties.description,
  emoji: catalogAppProperties.emoji,
  version: catalogAppProperties.version,
  package: `${CATALOG}plugin-package`,
  integrity: `${CATALOG}plugin-package-integrity`,
} as const;

/** One installable packaged plugin, as a catalog entry describes it. */
export interface CatalogPackage {
  /** The entry's shortname: stable across versions. */
  id: string;
  name: string;
  emoji?: string;
  description?: string;
  version: string;
  /** Absolute URL of the zip for exactly `version`. */
  package: string;
  /** `sha256-`, `sha384-` or `sha512-` followed by base64, as in SRI. */
  integrity: string;
}

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

const INTEGRITY = /^(sha256|sha384|sha512)-[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads a packaged plugin out of a catalog entry, or `undefined` for an entry
 * that is not one. Malformed fields skip the entry rather than fail the
 * catalog.
 */
export function parseCatalogPackage(
  entry: unknown,
  catalogUrl: string,
): CatalogPackage | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return undefined;
  }

  const values = entry as Record<string, unknown>;
  const p = catalogPackageProperties;
  const id = asString(values[p.shortname]);
  const name = asString(values[p.name]);
  const version = asString(values[p.version]);
  const pkg = asString(values[p.package]);
  const integrity = asString(values[p.integrity]);

  if (!id || !name || !version || !pkg || !integrity) return undefined;
  if (!INTEGRITY.test(integrity)) return undefined;

  let resolved: string;

  try {
    resolved = resolveModuleUrl(pkg, catalogUrl);
  } catch {
    return undefined;
  }

  return {
    id,
    name,
    version,
    package: resolved,
    integrity,
    emoji: asString(values[p.emoji]),
    description: asString(values[p.description]),
  };
}

/** Thirty-two megabytes: far above any view package, well below the node's cap. */
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;

/**
 * Downloads a package and returns its bytes, or throws unless they match the
 * integrity the catalog pinned. Nothing in it is read or run here.
 */
export async function fetchCatalogPackage(
  pkg: Pick<CatalogPackage, 'package' | 'integrity' | 'name' | 'version'>,
  transport: typeof fetch = fetch,
): Promise<Uint8Array> {
  const response = await transport(pkg.package, { credentials: 'omit' });

  if (!response.ok) {
    throw new Error(
      `${pkg.name} ${pkg.version} could not be downloaded (${response.status}) from ${pkg.package}`,
    );
  }

  // Refused before reading when the server says how big it is, so a hostile
  // URL cannot make the tab buffer an unbounded download first.
  const declared = Number(response.headers.get('content-length'));

  if (declared > MAX_PACKAGE_BYTES) {
    throw new Error(`${pkg.name} ${pkg.version} is larger than 32 MiB`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());

  if (bytes.length > MAX_PACKAGE_BYTES) {
    throw new Error(`${pkg.name} ${pkg.version} is larger than 32 MiB`);
  }

  const algorithm = pkg.integrity.split('-')[0] as
    | 'sha256'
    | 'sha384'
    | 'sha512';
  const actual = await subresourceIntegrity(bytes, algorithm);

  if (actual !== pkg.integrity) {
    throw new Error(
      `${pkg.name} ${pkg.version} does not match the catalog: expected ${pkg.integrity}, got ${actual}. Nothing was installed.`,
    );
  }

  return bytes;
}

/** A catalog package published to the node, ready for the person to review. */
export interface PublishedCatalogPackage {
  pkg: CatalogPackage;
  release: ReleaseReference;
  review: InstallationReview;
  /**
   * The package itself, for a drive no server hosts. Nothing is stored yet:
   * `release.url` is empty until installing writes the Release into the drive.
   */
  device?: ViewPackage;
}

type PublishStore = Pick<
  Store,
  'getAgent' | 'getServerUrl' | 'isUnhostedDrive'
>;

/**
 * Downloads and verifies a catalog package, then publishes it to the node as
 * a private Release of `drive`. Installs nothing: pass the result, with the
 * grants the person approved, to `installCatalogPackage` or
 * `updateCatalogPackage`.
 *
 * The Release is stored before the person reviews it, so a cancelled review
 * leaves it behind. That is harmless: a Release is addressed by the hash of
 * its bytes, so publishing the same package again reuses it.
 *
 * Only view-only packages (`plugin.json` and `ui.js`, no `plugin.wasm`) are
 * accepted for now. A catalog pins a URL and a hash but has no publisher
 * signature yet, so it is not trusted with code that runs on the server.
 *
 * In a drive no server hosts there is nowhere to publish: the package is only
 * read here, and installing it stores it in the drive.
 */
export async function publishCatalogPackage(
  store: PublishStore,
  options: { drive: string; pkg: CatalogPackage; transport?: typeof fetch },
): Promise<PublishedCatalogPackage> {
  const { drive, pkg } = options;
  const bytes = await fetchCatalogPackage(pkg, options.transport);

  if (store.isUnhostedDrive(drive)) {
    const device = await readViewPackage(bytes);

    return {
      pkg,
      // The hash the bytes were just checked against.
      release: { url: '', id: pkg.integrity },
      review: readInstallationReview({
        runtime: 'wasip2/1',
        version: pkg.version,
        manifest: device.manifest,
        id: pkg.integrity,
      }),
      device,
    };
  }

  const { id, subject, release, code } = await publishZipRelease(
    store,
    drive,
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
  );

  if (!isViewOnlyRelease(release as PublishedRelease)) {
    throw new Error(
      `${pkg.name} ${pkg.version} runs code on the server. Only view-only packages can be installed from a catalog for now; upload it in the drive settings instead.`,
    );
  }

  return {
    pkg,
    release: { url: subject, id, code },
    review: readInstallationReview({
      ...(release as PublishedRelease),
      id,
    }),
  };
}

/**
 * Installs a published catalog package: one Installation of its Release, with
 * the grants the person approved, marked with the catalog entry it came from.
 */
export async function installCatalogPackage(
  store: Store,
  options: {
    drive: string;
    published: PublishedCatalogPackage;
    grants: string[];
    config?: JSONValue;
  },
): Promise<string> {
  const { drive, published, grants, config } = options;
  const { pkg, review } = published;

  // The server compares these with the package's manifest.
  if (!review.name || !review.namespace) {
    throw new Error(`${pkg.name} has no name or namespace in its plugin.json`);
  }

  const agent = published.device && (await newDeviceAgent());
  const release = await releaseInDrive(store, drive, published);
  const subject = await installRelease(store, {
    drive,
    release,
    agent,
    name: review.name,
    namespace: review.namespace,
    description: review.description ?? pkg.description,
    version: pkg.version,
    config,
    grants,
  }).catch(async e => {
    // Nothing pins it, so it would only take space.
    if (published.device) await removeDeviceRelease(store, release.url);
    throw e;
  });
  await recordCatalogProvenance(store, drive, subject, {
    id: pkg.id,
    version: pkg.version,
    url: pkg.package,
    integrity: pkg.integrity,
  });

  return subject;
}

/** The Release to pin, stored in the drive first when no server holds it. */
async function releaseInDrive(
  store: Store,
  drive: string,
  { pkg, release, device }: PublishedCatalogPackage,
): Promise<ReleaseReference> {
  if (!device) return release;

  const url = await storeDeviceRelease(store, {
    drive,
    id: release.id,
    version: pkg.version,
    pkg: device,
  });

  return { url, id: release.id, code: device.source };
}

/**
 * Moves an Installation to a newer published catalog package, in place: it
 * keeps its subject, its config and the agent it signs as.
 */
export async function updateCatalogPackage(
  store: Store,
  options: {
    drive: string;
    subject: string;
    published: PublishedCatalogPackage;
    grants: string[];
  },
): Promise<void> {
  const { drive, subject, published, grants } = options;
  const { pkg } = published;
  const resource = await store.getResource(subject);

  if (!resource.hasClasses(server.classes.installation)) {
    throw new Error(
      `${subject} is not a plugin Installation, so ${pkg.name} cannot update it`,
    );
  }

  const previous = resource.get(server.properties.release);

  const release = await releaseInDrive(store, drive, published);

  // One commit: the new Release, its grants and where it came from.
  await setInstallationRelease(resource, {
    release,
    grants,
    version: pkg.version,
  });
  await setCatalogProvenance(store, drive, resource, {
    id: pkg.id,
    version: pkg.version,
    url: pkg.package,
    integrity: pkg.integrity,
  });
  await resource.save();
  if (release.code) await store.notifyAppCodeSaved(subject, release.code);

  if (published.device) await removeDeviceRelease(store, previous);
}

/**
 * A release with nothing that runs on the server: the view-only shape the
 * server checks too (`Manifest::is_view_only`).
 */
export function isViewOnlyRelease(
  release: Pick<PublishedRelease, 'runtime' | 'world' | 'manifest'>,
): boolean {
  const manifest = asRecord(release.manifest);
  const entrypoints = asRecord(manifest?.entrypoints);
  const exports = manifest?.exports;

  return (
    release.runtime === 'wasip2/1' &&
    (release.world ?? 'extension') === 'extension' &&
    // The server leaves `run: false` out of the manifest it stores.
    entrypoints !== undefined &&
    entrypoints.run !== true &&
    typeof entrypoints.view === 'string' &&
    entrypoints.classExtender === undefined &&
    (exports === undefined || (Array.isArray(exports) && exports.length === 0))
  );
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
