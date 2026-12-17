import type { JSONValue } from './value.js';
import type { Store } from './store.js';
import {
  catalogAppProperties,
  recordCatalogProvenance,
  resolveModuleUrl,
  subresourceIntegrity,
} from './catalog-app.js';
import {
  installRelease,
  publishZipRelease,
  readInstallationReview,
  updateInstallationRelease,
  type InstallationReview,
  type PublishedRelease,
  type ReleaseReference,
} from './plugin-install.js';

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
}

type PublishStore = Pick<Store, 'getAgent' | 'getServerUrl'>;

/**
 * Downloads and verifies a catalog package, then publishes it to the node as
 * a private Release of `drive`. Installs nothing: pass the result, with the
 * grants the person approved, to `installCatalogPackage` or
 * `updateCatalogPackage`.
 */
export async function publishCatalogPackage(
  store: PublishStore,
  options: { drive: string; pkg: CatalogPackage; transport?: typeof fetch },
): Promise<PublishedCatalogPackage> {
  const { drive, pkg } = options;
  const bytes = await fetchCatalogPackage(pkg, options.transport);
  const { id, subject, release } = await publishZipRelease(
    store,
    drive,
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/zip' }),
  );

  return {
    pkg,
    release: { url: subject, id },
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
  const { pkg, release, review } = published;

  // The server compares these with the package's manifest.
  if (!review.name || !review.namespace) {
    throw new Error(`${pkg.name} has no name or namespace in its plugin.json`);
  }

  const subject = await installRelease(store, {
    drive,
    release,
    name: review.name,
    namespace: review.namespace,
    description: review.description ?? pkg.description,
    version: pkg.version,
    config,
    grants,
  });
  await recordCatalogProvenance(store, drive, subject, {
    id: pkg.id,
    version: pkg.version,
    url: pkg.package,
    integrity: pkg.integrity,
  });

  return subject;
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
  const { pkg, release } = published;
  await updateInstallationRelease(store, subject, {
    release,
    grants,
    version: pkg.version,
  });
  await recordCatalogProvenance(store, drive, subject, {
    id: pkg.id,
    version: pkg.version,
    url: pkg.package,
    integrity: pkg.integrity,
  });
}
