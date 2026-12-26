import {
  canonicalizeScheme,
  core,
  isAtomicIdentifier,
  isNotFound,
  isTransportError,
  isUnauthorized,
  withDeadline,
  type Resource,
  type Store,
} from '@tomic/lib';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { sameDrive } from '../driveSubjects';
import {
  desktopDriveRoute,
  desktopServers,
  type DesktopServers,
} from '../managed/desktopDrive';

const latest = new WeakMap<Store, symbol>();

/** After this the other servers are asked too: the one in use may be down. */
const HEAD_START_MS = 1_500;
const SEARCH_MS = 5_000;
const PARENTS_MS = 2_000;

interface Answer {
  origin: string;
  resource: Resource;
}

/**
 * Get what a notification is about ready to open. In a browser there is
 * nothing to do: one server answers for everything.
 *
 * In the desktop app an inbox row can have cached a miss. The route of the
 * open drive can still have been unknown when it was read, or the item is in
 * another drive, on another server. A notification does not say which: the
 * inbox lives in the private drive, so its parent is no evidence either.
 *
 * First the server of the open drive is asked, then the servers this app
 * already trusts with the person's drives (`desktopServers`), until one has
 * the item. Its drive is then read there from now on, and its parents are read
 * along, so that the page doesn't look for them on the server in use. Never ask
 * a directory, or a host that a resource names.
 *
 * `along`: something in the same drive that the page needs, such as the chat
 * log page of a comment.
 */
export async function prepareNotificationTarget(
  store: Store,
  target: string,
  along?: string,
): Promise<'open' | 'missing' | 'cancelled'> {
  const attempt = Symbol();
  latest.set(store, attempt);
  if (!isAtomicIdentifier(target)) return 'open';
  const drive = store.getDrive();
  const agent = store.getAgent()?.subject;
  const route = drive ? desktopDriveRoute(store, drive) : undefined;
  const initialServer = store.getServerUrl();

  const current = () =>
    latest.get(store) === attempt &&
    store.getAgent()?.subject === agent &&
    store.getDrive() === drive &&
    (!drive || desktopDriveRoute(store, drive) === route) &&
    store.getServerUrl() === (route?.origin ?? initialServer);

  if (route && !route.origin && route.pending) await route.pending;
  if (!current()) return 'cancelled';

  if (hasContent(cachedCopy(store, target))) return 'open';
  // Not the desktop app.
  if (!route && !desktopServers(store)) return 'open';

  const here = readAt(store, target, store.getServerUrl());
  let first = await withDeadline(here, HEAD_START_MS, undefined);
  if (!current()) return 'cancelled';

  if (!first || !settles(first.resource)) {
    const servers = desktopServers(store);
    const found = servers && (await search(store, target, here, servers));
    if (!current()) return 'cancelled';

    if (found) {
      await openFrom(store, found, servers, along, current);

      return current() ? 'open' : 'cancelled';
    }

    first ??= await withDeadline(here, 0, undefined);
    if (!current()) return 'cancelled';
  }

  // Without an answer the page asks again, and shows what went wrong.
  if (!first) return 'open';
  const { error } = first.resource;

  if (isNotFound(error) || (!error && !hasContent(first.resource)))
    return 'missing';

  // The page handles access requests and connection errors.
  store.applyIncoming({ ...first, subject: target, source: 'http-fetch' });

  return 'open';
}

const cachedCopy = (store: Store, subject: string) =>
  store.resources.get(store.normalizeSubject(subject));

const hasContent = (resource?: Resource) =>
  !!resource?.isReady() && !resource.error && !!resource.getEntries().length;

/** The server has it, also when it doesn't show it to this person. */
const settles = (resource: Resource) =>
  hasContent(resource) || isUnauthorized(resource.error);

/** What `origin` itself says about `subject`, leaving the store as it is. */
async function readAt(
  store: Store,
  subject: string,
  origin: string,
  drive?: string,
): Promise<Answer | undefined> {
  try {
    const resource = await store.fetchResourceFromServer(subject, {
      drive,
      trustedServer: origin,
      noWebSocket: true,
      transient: true,
    });

    return resource.error ||
      canonicalizeScheme(resource.subject) === canonicalizeScheme(subject)
      ? { origin, resource }
      : undefined;
  } catch {
    // Nothing was asked: the item is on this device only.
    return undefined;
  }
}

/** The first server with the item, or else one that refuses to show it. */
async function search(
  store: Store,
  target: string,
  here: Promise<Answer | undefined>,
  servers: DesktopServers,
): Promise<Answer | undefined> {
  let refused: Answer | undefined;
  const asked = new Set([store.getServerUrl()]);

  const found = new Promise<Answer | undefined>(resolve => {
    const judge = (answer?: Answer) => {
      if (!answer) return;
      if (isUnauthorized(answer.resource.error)) refused ??= answer;
      else if (hasContent(answer.resource) && isHolder(store, answer, servers))
        resolve(answer);
    };

    const ask = async (origin: string) => {
      if (asked.has(origin)) return;
      asked.add(origin);
      judge(await readAt(store, target, origin));
    };

    const askAll = (origins: string[]) => Promise.all(origins.map(ask));

    void Promise.all([
      here.then(judge),
      askAll(servers.known),
      servers.account.then(askAll),
    ]).then(() => resolve(undefined));
  });

  return (await withDeadline(found, SEARCH_MS, undefined)) ?? refused;
}

/** Whether the server that answered is the one of the item's drive. Another
 * can hold an old copy, or claim a drive that isn't its own. */
function isHolder(
  store: Store,
  { origin, resource }: Answer,
  servers: DesktopServers,
): boolean {
  if (origin === store.getServerUrl()) return true;
  const drive = stampedDrive(resource);
  if (!drive) return true;
  if (store.isUnhostedDrive(drive)) return false;
  // The server in use answers for the open drive.
  if (sameDrive(drive, store.getDrive())) return false;
  const known = store.getKnownDriveServer(drive) ?? servers.hostOf(drive);

  return !known || known === origin;
}

/** Put the item in the store with what the page reads next: its drive, its
 * parents and `along`, from the server that has it. */
async function openFrom(
  store: Store,
  { origin, resource }: Answer,
  servers: DesktopServers,
  along: string | undefined,
  current: () => boolean,
): Promise<void> {
  const target = resource.subject;
  const drive = resource.error ? undefined : stampedDrive(resource);
  const elsewhere = origin !== store.getServerUrl();

  if (
    elsewhere &&
    drive &&
    !store.getKnownDriveServer(drive) &&
    // A drive that is here already, and that nothing places on this server,
    // can be another one of this person. The item opens all the same.
    (servers.hostOf(drive) === origin || !hasContent(cachedCopy(store, drive)))
  )
    store.setDriveServer(drive, origin);

  store.applyIncoming({ subject: target, resource, source: 'http-fetch' });
  if (!elsewhere || !drive) return;

  const reads = new Map<string, Promise<Resource | undefined>>();

  const load = async (subject: string) => {
    const cached = cachedCopy(store, subject);
    if (hasContent(cached)) return cached;
    const answer = await readAt(store, subject, origin, drive);
    // An access error or a miss of this server counts. Its silence does not.
    if (!answer || isTransportError(answer.resource.error) || !current())
      return;
    store.applyIncoming({ ...answer, subject, source: 'http-fetch' });

    return answer.resource;
  };

  const read = (subject: string) => {
    const key = store.normalizeSubject(subject);
    const pending = reads.get(key) ?? load(subject);
    reads.set(key, pending);

    return pending;
  };

  const climb = async () => {
    const seen = new Set([store.normalizeSubject(target)]);
    let at: Resource | undefined = resource;

    while (at) {
      const parent = at.get(core.properties.parent);
      if (typeof parent !== 'string' || !parent) return;
      const key = store.normalizeSubject(parent);
      if (seen.has(key)) return;
      seen.add(key);
      at = await read(parent);
    }
  };

  await withDeadline(
    Promise.all([climb(), read(drive), along && read(along)]),
    PARENTS_MS,
    undefined,
  );
}
