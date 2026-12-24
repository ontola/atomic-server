// @wc-ignore-file
import { core, server, type Resource, type Store } from '@tomic/react';
import {
  canonicalizeScheme,
  decodeB64,
  decodeGenesisCert,
  genesisSignerDid,
  identifierBody,
  verifyGenesisCert,
  type GenesisCert,
} from '@tomic/lib';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { sameDrive } from '@helpers/driveSubjects';

const GENESIS_PROP = 'https://atomicdata.dev/properties/genesis';

/** Same limit as the server (`MAX_PARENT_DEPTH` in `hierarchy.rs`). */
const MAX_PARENTS = 64;

/** How long to wait for the app and its parents. */
const WAIT_MS = 10_000;

export interface AppOrigin {
  /** The account made the app itself, in a drive that it also made. */
  own: boolean;
  /** The name of the drive, when it could be read and someone else made it. */
  driveName?: string;
}

/**
 * Where an app comes from, as far as it is known for `agent`.
 *
 * Goes by birth certificates: a resource's subject is its maker's signature
 * over one. `own` means that this account made the app, everything between it
 * and its drive, and the drive, and made them where they are now. Values such
 * as `parent`, `drive` and `createdBy` do not settle it, nor do write rights.
 *
 * Anything unknown (an unreadable parent, no certificate, no answer in time)
 * is not own. Never rejects.
 */
export async function findAppOrigin(
  store: Pick<Store, 'getResource'>,
  app: string,
  /** The drive the app is about to run in. */
  drive: string,
  agent: string | undefined,
): Promise<AppOrigin> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<AppOrigin>(resolve => {
    timer = setTimeout(() => resolve({ own: false }), WAIT_MS);
  });

  try {
    return await Promise.race([readOrigin(store, app, drive, agent), tooLong]);
  } catch {
    return { own: false };
  } finally {
    clearTimeout(timer);
  }
}

async function readOrigin(
  store: Pick<Store, 'getResource'>,
  app: string,
  drive: string,
  agent: string | undefined,
): Promise<AppOrigin> {
  const chain = await readChain(store, app);
  const root = chain?.at(-1);
  if (!chain || !root) return { own: false };

  const certs = await Promise.all(chain.map(birthCertificate));
  const isMine = (cert: GenesisCert | undefined): cert is GenesisCert =>
    !!cert && !!agent && sameAgentKey(genesisSignerDid(cert), agent);
  const subjects = new Set(chain.map(r => canonicalizeScheme(r.subject)));

  const own =
    sameDrive(root.subject, drive) &&
    certs.every(
      (cert, i) =>
        isMine(cert) &&
        (chain[i] === root || subjects.has(canonicalizeScheme(cert.drive))),
    );

  if (own) return { own };

  const name = root.get(core.properties.name);

  return {
    own,
    driveName:
      !isMine(certs.at(-1)) && typeof name === 'string' && name
        ? name
        : undefined,
  };
}

/** The app and its parents up to the drive; undefined if one can't be read. */
async function readChain(
  store: Pick<Store, 'getResource'>,
  app: string,
): Promise<Resource[] | undefined> {
  const chain: Resource[] = [];
  let next: unknown = app;

  while (typeof next === 'string' && next && chain.length < MAX_PARENTS) {
    const resource: Resource = await store.getResource(next);
    if (resource.error || resource.loading) return undefined;

    chain.push(resource);
    if (resource.hasClasses(server.classes.drive)) return chain;

    next = resource.get(core.properties.parent);
  }

  return undefined;
}

/** The certificate `resource`'s subject is the signature of, if it checks out. */
async function birthCertificate(
  resource: Resource,
): Promise<GenesisCert | undefined> {
  const encoded = resource.get(GENESIS_PROP) as unknown;
  const signature = identifierBody(resource.subject);
  if (typeof encoded !== 'string' || !signature) return undefined;

  try {
    const cert = decodeGenesisCert(decodeB64(encoded));

    return (await verifyGenesisCert(cert, signature)) ? cert : undefined;
  } catch {
    return undefined;
  }
}
