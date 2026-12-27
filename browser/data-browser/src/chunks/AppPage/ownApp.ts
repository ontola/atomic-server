// @wc-ignore-file
import { commits, core, server, type Resource, type Store } from '@tomic/react';
import {
  canonicalizeScheme,
  decodeB64,
  decodeGenesisCert,
  GENESIS,
  genesisSignerDid,
  identifierBody,
  verifyGenesisCert,
  type GenesisCert,
} from '@tomic/lib';
import { sameAgentKey } from '@helpers/verifyAgentSecret';
import { sameDrive } from '@helpers/driveSubjects';
import { appAgentOf } from './appAgent';

/** Same limit as the server (`MAX_PARENT_DEPTH` in `hierarchy.rs`). */
const MAX_PARENTS = 64;

/** How long to wait for the app and its parents. */
const WAIT_MS = 10_000;

export interface AppOrigin {
  /**
   * The account made the app, in a drive it also made, only it can write there,
   * and no one else is known to have made the last edit of the code.
   */
  own: boolean;
  /** The name of the drive, when it could be read and someone else made it. */
  driveName?: string;
}

interface AppPlace {
  app: string;
  /** The resource that holds the app's code. */
  code: string;
  /** The drive the app is about to run in. */
  drive: string;
}

/**
 * Where an app comes from, as far as it is known for `agent`.
 *
 * Goes by birth certificates: a resource's subject is its maker's signature
 * over one. `own` means that this account made the app, its code resource,
 * everything between those and the drive, and the drive, and made them where
 * they are now. Values such as `parent`, `drive` and `createdBy` do not settle
 * it. It also means that none of them can be written by anyone else now, other
 * than by the app itself, and that the last known edit of the code is not by
 * anyone else.
 *
 * Anything unknown (an unreadable parent, no certificate, no answer in time)
 * is not own. Never rejects.
 */
export async function findAppOrigin(
  store: Store,
  place: AppPlace,
  agent: string | undefined,
): Promise<AppOrigin> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<AppOrigin>(resolve => {
    timer = setTimeout(() => resolve({ own: false }), WAIT_MS);
  });

  try {
    return await Promise.race([readOrigin(store, place, agent), tooLong]);
  } catch {
    return { own: false };
  } finally {
    clearTimeout(timer);
  }
}

async function readOrigin(
  store: Store,
  place: AppPlace,
  agent: string | undefined,
): Promise<AppOrigin> {
  const { app, code, drive } = place;
  const chain = await readChain(store, app);
  const root = chain?.at(-1);
  if (!chain || !root) return { own: false };

  const madeChain = async (resources: Resource[]) => {
    const subjects = new Set(resources.map(r => canonicalizeScheme(r.subject)));
    const certs = await Promise.all(resources.map(birthCertificate));

    return (
      sameDrive(resources.at(-1)!.subject, drive) &&
      certs.every(
        (cert, i) =>
          isBy(cert, agent) &&
          (i === resources.length - 1 ||
            subjects.has(canonicalizeScheme(cert.drive))),
      )
    );
  };

  const codeChain = code === app ? chain : await readChain(store, code);
  const own =
    !!agent &&
    !!codeChain &&
    (await madeChain(chain)) &&
    (await madeChain(codeChain)) &&
    (await onlyWriter(store, place, [...chain, ...codeChain], agent));

  if (own) return { own };

  const name = root.get(core.properties.name);

  return {
    own,
    driveName:
      !isBy(await birthCertificate(root), agent) &&
      typeof name === 'string' &&
      name
        ? name
        : undefined,
  };
}

export const isBy = (
  cert: GenesisCert | undefined,
  agent: string | undefined,
): cert is GenesisCert =>
  !!cert && !!agent && sameAgentKey(genesisSignerDid(cert), agent);

/**
 * Whether `agent` and the app itself are all who can write `resources`, and
 * no one else is known to have made the last edit of the code.
 */
async function onlyWriter(
  store: Store,
  { app, code, drive }: AppPlace,
  resources: Resource[],
  agent: string,
): Promise<boolean> {
  if (
    resources.some(
      r => r.hasClasses(server.classes.drive) && r.get(core.properties.parent),
    )
  )
    return false;

  const others = resources
    .flatMap(r => (r.get(core.properties.write) as unknown) ?? [])
    .concat((await findLastSigner(store, code)) ?? [])
    .filter(w => typeof w !== 'string' || !sameAgentKey(w, agent));
  if (others.length === 0) return true;

  // An unhosted drive's own word is all there is on which agent is the app's.
  if (!store.noServer && store.isUnhostedDrive(drive)) return false;
  const appAgent = await appAgentOf(store, { app, drive });

  return others.every(w => typeof w === 'string' && sameAgentKey(w, appAgent));
}

/**
 * Who signed the last known edit of `subject`, when that is known. Asks no
 * server about a drive that none holds. Never rejects.
 */
async function findLastSigner(
  store: Store,
  subject: string,
): Promise<string | undefined> {
  try {
    const commit = (await store.getResource(subject)).get(
      commits.properties.lastCommit,
    );
    if (typeof commit !== 'string') return undefined;
    const signer = (
      store.isUnhostedSubject(subject)
        ? await store.getLocalResource(commit)
        : await store.getResource(commit)
    ).get(commits.properties.signer);

    return typeof signer === 'string' && signer ? signer : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The name of who signed the last known edit of `subject`, when that is known
 * and not `agent`. Never rejects.
 */
export async function findLastEditor(
  store: Store,
  subject: string,
  agent: string,
): Promise<string | undefined> {
  try {
    const signer = await findLastSigner(store, subject);
    if (!signer || sameAgentKey(signer, agent)) return undefined;
    const name = (await store.getResource(signer)).get(core.properties.name);

    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The app and its parents up to the drive; undefined if one can't be read. */
export async function readChain(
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
export async function birthCertificate(
  resource: Resource,
): Promise<GenesisCert | undefined> {
  const encoded = resource.get(GENESIS) as unknown;
  const signature = identifierBody(resource.subject);
  if (typeof encoded !== 'string' || !signature) return undefined;

  try {
    const cert = decodeGenesisCert(decodeB64(encoded));

    return (await verifyGenesisCert(cert, signature)) ? cert : undefined;
  } catch {
    return undefined;
  }
}
