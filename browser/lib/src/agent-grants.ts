import { Agent } from './agent.js';
import { publishIssuedAgentProfile } from './issue-access-agent.js';
import { isNotFound } from './error.js';
import { core } from './ontologies/core.js';
import { server as serverOntology } from './ontologies/server.js';
import type { Resource } from './resource.js';
import { buildSearchSubject } from './search.js';
import type { Store } from './store.js';
import { sameAgent } from './subject.js';

/**
 * Rights a person gives an Agent that holds its own key (an app that made a
 * keypair and asked to be allowed, like the Atomic MCP server).
 *
 * Only an agent may edit its own Agent resource, so nothing about the grant
 * can be written there. The ACLs on the shared resources are the record:
 * both sides find the grants by searching for resources whose `read`,
 * `append` or `write` lists the agent. Search only returns what the searcher may read,
 * so the app sees what it was given and the person sees what they gave.
 */

/** The agents that may create children below a resource. */
export const APPEND_RIGHT = 'https://atomicdata.dev/properties/append';

/**
 * How much a key may do in a place, each level including the one before:
 *  - `read`: open everything there.
 *  - `append`: also add to it. The server puts the creator of a resource in
 *    its `write`, so the key can change and delete what it added itself, and
 *    nothing else.
 *  - `write`: also change and delete everything there, rights included.
 */
export type GrantLevel = 'read' | 'append' | 'write';

export interface AgentGrant {
  subject: string;
  read: boolean;
  append: boolean;
  write: boolean;
}

/**
 * Whether a person gave this grant. With only `write`, the key holds it
 * because it created the resource (the server adds a creator to `write`).
 */
export function isGivenGrant(grant: AgentGrant): boolean {
  return grant.read || grant.append;
}

export function levelOfGrant(grant: AgentGrant): GrantLevel {
  return grant.write ? 'write' : grant.append ? 'append' : 'read';
}

/** The properties a level puts the agent in. */
const LEVEL_PROPERTIES: Record<GrantLevel, string[]> = {
  read: [core.properties.read],
  append: [core.properties.read, APPEND_RIGHT],
  // `write` implies `append` on the server, so it is not listed separately.
  write: [core.properties.read, core.properties.write],
};

const RIGHTS = [core.properties.read, APPEND_RIGHT, core.properties.write];

/** The most hits `/search` returns. */
const SEARCH_LIMIT = 500;

/** Some targets could not be granted. The others were, and stay granted. */
export class GrantAgentError extends Error {
  constructor(
    public readonly granted: string[],
    public readonly failed: { subject: string; error: unknown }[],
  ) {
    super(
      failed
        .map(f =>
          f.error instanceof Error ? f.error.message : String(f.error),
        )
        .join('; '),
    );
    this.name = 'GrantAgentError';
  }
}

/**
 * Give `agent` a {@link GrantLevel} on each target. One target that cannot
 * be saved (a drive the node does not host, say) does not stop the rest: every
 * target is tried, and a {@link GrantAgentError} afterwards lists what
 * succeeded and what did not. Grants that went through are not undone.
 *
 * Returns the targets whose grant is only saved on this device (offline): the
 * server does not know the agent there until the save is delivered.
 */
export async function grantAgent(
  store: Store,
  agent: string,
  targets: string[],
  level: GrantLevel,
): Promise<{ undelivered: string[] }> {
  const granted: string[] = [];
  const undelivered: string[] = [];
  const failed: { subject: string; error: unknown }[] = [];

  for (const target of targets) {
    try {
      const resource = await store.getResource(target);

      if (resource.error) {
        throw resource.error;
      }

      await resource.loadRights();

      for (const property of LEVEL_PROPERTIES[level]) {
        resource.push(property, [agent], true);
      }

      if (!isDelivered(await resource.save())) undelivered.push(target);
      granted.push(target);
    } catch (error) {
      failed.push({ subject: target, error });
    }
  }

  if (failed.length > 0) {
    throw new GrantAgentError(granted, failed);
  }

  return { undelivered };
}

const isDelivered = (status: Awaited<ReturnType<Resource['save']>>) =>
  status === 'persisted' || status === 'noop';

/** The resources whose ACL names `agent`, as far as the store's agent can see. */
export async function grantsTo(
  store: Store,
  agent: string,
): Promise<AgentGrant[]> {
  const { grants } = await searchGrants(property =>
    store.search('', {
      filters: { [property]: agent },
      limit: SEARCH_LIMIT,
    }),
  );

  return grants;
}

async function searchGrants(
  search: (property: string) => Promise<string[]>,
): Promise<{ grants: AgentGrant[]; more: boolean }> {
  const hits = await Promise.all(RIGHTS.map(search));
  const [read, append, write] = hits.map(subjects => new Set(subjects));

  return {
    grants: [...new Set(hits.flat())].map(subject => ({
      subject,
      read: read.has(subject),
      append: append.has(subject),
      write: write.has(subject),
    })),
    more: hits.some(subjects => subjects.length >= SEARCH_LIMIT),
  };
}

/** Rounds of search that found only what was already handled, before giving up
 * on a page that stays full. */
const STALE_ROUNDS = 5;
/** Ends a revoke that keeps finding more, such as when the grant itself could
 * not be removed and the key keeps adding. */
const MAX_ROUNDS = 200;

/** A resource an agent was given rights on, and the server that holds it. */
export interface GrantedPlace {
  subject: string;
  /** Origin, such as `https://example.com`. */
  server: string;
}

/** `subjects` with the server each is saved to. Leaves out what no server
 * hosts: a key cannot reach that. */
export function grantedPlaces(
  store: Store,
  subjects: string[],
): GrantedPlace[] {
  return subjects.flatMap(subject => {
    const server = serverHolding(store, subject);

    return server ? [{ subject, server }] : [];
  });
}

export interface RevokeFailure {
  subject: string;
  reason: string;
  /** Set when the place is on this server, and saving here would go to
   * another one: open its drive there first. */
  elsewhere?: string;
}

export interface RevokeAgentReport {
  revoked: string[];
  failed: RevokeFailure[];
  /** Servers that did not answer a search for more. */
  unreachable: string[];
  /** Known places, and what the copy on this device lists, that none of the
   * servers asked has. */
  unlocated: string[];
  /** Every server asked confirmed that the agent has nothing left there, and
   * each known place was on one of them. False when anything failed, did not
   * answer or could not be found. Says nothing about servers that were not
   * asked. */
  complete: boolean;
}

/**
 * Take `agent` off every resource that grants it, including what it created
 * itself and what is in the Trash. Only what a server confirmed counts as
 * revoked: the copy on this device never does.
 *
 * `known` are the places it was given, with their server. They go first, so
 * the key cannot add more in the meantime, and do not wait for the index. The
 * server that holds such a place now is asked too: the drive may have moved.
 * Then each of these servers, and `servers` (default: the one in use), is
 * searched until nothing new turns up. One search returns at most
 * {@link SEARCH_LIMIT} hits. Every resource is tried once: one that fails, or
 * that a lagging index still lists, cannot keep it going.
 */
export async function revokeAgent(
  store: Store,
  agent: string,
  {
    known = [],
    servers = [store.getServerUrl()],
    retryMs = 500,
  }: { known?: GrantedPlace[]; servers?: string[]; retryMs?: number } = {},
): Promise<RevokeAgentReport> {
  const revoked = new Set<string>();
  const failed: RevokeFailure[] = [];
  const unreachable: string[] = [];
  const unlocated: string[] = [];
  const handled = new Set<string>();
  let endless = false;

  /** Returns whether the resource was there, also when revoking failed. */
  const attempt = async (
    subject: string,
    run: () => Promise<boolean | undefined>,
  ) => {
    try {
      const removed = await run();
      if (removed) revoked.add(subject);

      return removed !== undefined;
    } catch (e) {
      failed.push({
        subject,
        reason: e instanceof Error ? e.message : String(e),
        ...(e instanceof ElsewhereError && { elsewhere: e.server }),
      });

      return true;
    }
  };

  const revokeAt = async (subject: string, server: string) => {
    const key = `${server} ${subject}`;
    if (handled.has(key)) return 'handled';
    handled.add(key);
    handled.add(subject);

    return (await attempt(subject, () =>
      removeAt(store, server, subject, agent),
    ))
      ? 'found'
      : 'missing';
  };

  const others = servers.map(httpOrigin).filter(o => o !== undefined);
  const inUse = httpOrigin(store.getServerUrl());
  const origins = new Set<string>();

  for (const { subject, server } of known) {
    const recorded = httpOrigin(server);

    if (!recorded) {
      failed.push({ subject, reason: `Not a server: ${server}` });
      continue;
    }

    const ask = new Set([recorded]);
    const now = serverHolding(store, subject);
    // The caller can leave out the one in use, when it is not a server.
    if (now && (now !== inUse || others.includes(now))) ask.add(now);
    let found = false;

    for (const origin of ask) {
      origins.add(origin);
      found = (await revokeAt(subject, origin)) !== 'missing' || found;
    }

    if (!found) unlocated.push(subject);
  }

  for (const origin of others) origins.add(origin);

  for (const origin of origins) {
    let stale = 0;

    for (let round = 0; ; round++) {
      let found: Awaited<ReturnType<typeof searchGrants>>;

      try {
        found = await searchGrants(property =>
          searchAt(store, origin, property, agent),
        );
      } catch {
        unreachable.push(origin);
        break;
      }

      let fresh = false;

      for (const { subject } of givenFirst(found.grants)) {
        fresh = (await revokeAt(subject, origin)) !== 'handled' || fresh;
      }

      if (!fresh && !found.more) break;
      stale = fresh ? 0 : stale + 1;

      if (stale > STALE_ROUNDS || round >= MAX_ROUNDS) {
        endless = true;
        break;
      }

      // A full page of what was already handled: the index is behind.
      if (!fresh) await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }

  // What only the copy on this device lists: not in an index yet, not
  // delivered yet, or on a server that was not asked.
  const local = await searchGrants(property =>
    store.search('', {
      filters: { [property]: agent },
      limit: SEARCH_LIMIT,
      includeTrashed: true,
      localOnly: true,
    }),
  );

  for (const { subject } of givenFirst(local.grants)) {
    if (handled.has(subject)) continue;

    if (store.isUnhostedSubject(subject)) {
      await attempt(subject, () => removeHere(store, subject, agent));
      continue;
    }

    const server = serverHolding(store, subject);

    if (server && store.outbox.hasPending(subject)) {
      await revokeAt(subject, server);
      continue;
    }

    await attempt(subject, async () => {
      let held = false;
      let removed = false;

      for (const origin of origins) {
        const rights = await rightsAt(store, origin, subject, agent);
        if (rights === undefined) continue;
        held = true;

        if (rights.length > 0) {
          removed = (await removeAt(store, origin, subject, agent)) || removed;
        }
      }

      if (!held) unlocated.push(subject);

      return removed;
    });
  }

  const stillThere = new Set(failed.map(failure => failure.subject));

  return {
    revoked: [...revoked].filter(subject => !stillThere.has(subject)),
    failed,
    unreachable,
    unlocated,
    complete:
      !endless &&
      failed.length === 0 &&
      unreachable.length === 0 &&
      unlocated.length === 0,
  };
}

class ElsewhereError extends Error {
  constructor(public readonly server: string) {
    super(`This is on ${server}, and saving here would go to another server.`);
    this.name = 'ElsewhereError';
  }
}

const givenFirst = (grants: AgentGrant[]) =>
  [...grants].sort((a, b) => Number(isGivenGrant(b)) - Number(isGivenGrant(a)));

function httpOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const { protocol, origin } = new URL(url);

  return protocol === 'https:' || protocol === 'http:' ? origin : undefined;
}

/** Where a save of `subject` goes, or undefined when no server hosts it. */
function serverHolding(store: Store, subject: string): string | undefined {
  return store.isUnhostedSubject(subject)
    ? undefined
    : httpOrigin(store.serverForSubject(subject));
}

const isListed = (ids: unknown, agent: string) =>
  [ids ?? []].flat().some(id => typeof id === 'string' && sameAgent(id, agent));

/** The rights `agent` has on `subject` according to `server` itself, or
 * undefined when that server does not have the resource (any more). Throws on
 * any other answer, and on none. */
async function rightsAt(
  store: Store,
  server: string,
  subject: string,
  agent: string,
): Promise<string[] | undefined> {
  let values: Awaited<ReturnType<Store['readServerSnapshot']>>;

  try {
    values = await store.readServerSnapshot(subject, server);
  } catch (e) {
    if (isNotFound(e as Error)) return undefined;

    throw e;
  }

  // A request cut off by leaving the page comes back empty, without an error.
  if (Object.keys(values).length === 0)
    throw new Error(`${server} did not answer.`);

  return RIGHTS.filter(property => isListed(values[property], agent));
}

/** The hits of `server`'s own index. Throws when it did not answer. */
async function searchAt(
  store: Store,
  server: string,
  property: string,
  agent: string,
): Promise<string[]> {
  const values = await store.readServerSnapshot(
    buildSearchSubject(server, '', {
      filters: { [property]: agent },
      limit: SEARCH_LIMIT,
      includeTrashed: true,
    }),
    server,
  );
  const results = values[serverOntology.properties.results];

  if (!Array.isArray(results)) throw new Error(`${server} did not answer.`);

  return results as string[];
}

/** Take `agent` off `subject` and have `server` confirm it. Returns whether
 * there was anything to remove, or undefined when `server` does not have the
 * resource (any more). */
async function removeAt(
  store: Store,
  server: string,
  subject: string,
  agent: string,
): Promise<boolean | undefined> {
  if (serverHolding(store, subject) !== server) {
    const rights = await rightsAt(store, server, subject, agent);
    if (rights?.length) throw new ElsewhereError(server);

    return rights && false;
  }

  let removed = false;

  // The server adds a creator to `write` while applying the commit, so the
  // copy on this device can lack it. Then get the server's copy, once.
  for (const retry of [true, false]) {
    removed = (await removeHere(store, subject, agent)) || removed;

    const rights = await rightsAt(store, server, subject, agent);
    if (!rights) return undefined;
    if (rights.length === 0) return removed;

    if (retry) {
      await store.fetchResourceFromServer(subject, { noWebSocket: true });
    }
  }

  throw new Error(`${server} still lists this key.`);
}

/** Take `agent` off the copy on this device and save that. Throws when the
 * save was not delivered. */
async function removeHere(
  store: Store,
  subject: string,
  agent: string,
): Promise<boolean> {
  const resource = await store.getResource(subject);

  // Not readable here. The server decides whether it is gone.
  if (resource.error) return false;

  const properties = RIGHTS.filter(property =>
    isListed(resource.getSubjects(property), agent),
  );

  if (properties.length === 0) return false;

  for (const property of properties) {
    await resource.set(
      property,
      resource.getSubjects(property).filter(id => !sameAgent(id, agent)),
    );
  }

  if (!isDelivered(await resource.save())) {
    throw new Error(
      'Saved on this device, but the server does not know it yet.',
    );
  }

  return true;
}

/**
 * Asking for access from an app that holds its own key: a CLI, an MCP server,
 * a script, another app. The app makes a keypair, sends the person to
 * {@link connectAgentUrl}, and waits with {@link waitForGrant}. The person's
 * secret never leaves their app, and what they allow is revocable from
 * account settings (Apps and keys).
 */
export const CONNECT_AGENT_PATH = '/app/connect-agent';

export interface ConnectAgentRequest {
  /** The app's public key (base64), or its agent subject. */
  publicKey: string;
  /** What the person sees, e.g. "Claude Code on MacBook". */
  name: string;
  /** Preselect "Read and edit". The person still decides. */
  write?: boolean;
  /** Preselect these resources. The person still decides. */
  targets?: string[];
}

/** The page in the app where the person allows a key. */
export function connectAgentUrl(
  appUrl: string,
  request: ConnectAgentRequest,
): string {
  const url = new URL(CONNECT_AGENT_PATH, appUrl);
  url.searchParams.set('key', request.publicKey);
  url.searchParams.set('name', request.name);

  if (request.write) {
    url.searchParams.set('write', '1');
  }

  for (const target of request.targets ?? []) {
    url.searchParams.append('target', target);
  }

  return url.toString();
}

/**
 * What the person shared with `agent`, see {@link isGivenGrant}: not what it
 * created itself.
 */
export async function sharedWith(
  store: Store,
  agent: string,
): Promise<string[]> {
  return (await grantsTo(store, agent))
    .filter(isGivenGrant)
    .map(grant => grant.subject);
}

/**
 * Poll until the person allows `agent` (the store must sign as it), and
 * return what they shared. Rejects after `timeoutMs` or when `signal` aborts.
 */
export async function waitForGrant(
  store: Store,
  agent: string,
  opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
): Promise<string[]> {
  const deadline = Date.now() + (opts.timeoutMs ?? 15 * 60 * 1000);

  for (;;) {
    const shared = await sharedWith(store, agent);

    if (shared.length > 0) {
      return shared;
    }

    opts.signal?.throwIfAborted();

    if (Date.now() > deadline) {
      throw new Error('Nobody allowed this key in time.');
    }

    await new Promise(resolve => setTimeout(resolve, opts.intervalMs ?? 2000));
  }
}

/**
 * Put a readable name on the store's own Agent resource, so the person sees
 * it in Apps and keys rather than a key. Only an agent may edit its own
 * Agent resource, so the app has to do this itself.
 */
export async function publishAgentName(
  store: Store,
  name: string,
): Promise<void> {
  const subject = store.getAgent()?.subject;

  if (!subject) {
    throw new Error('publishAgentName needs a store that signs as the app');
  }

  const profile = await store.getResource(subject);

  if (profile.get(core.properties.name) === name) {
    return;
  }

  await profile.set(core.properties.name, name, false);
  await profile.save();
}

/**
 * Put a readable name on the Agent resource of a key the person just made,
 * signed by that key, while the store stays signed in as the person. No second
 * store or connection is involved, and the key is forgotten when this settles.
 */
export async function publishKeyName(
  store: Store,
  secret: string,
  name: string,
): Promise<void> {
  const key = Agent.fromSecret(secret, 'js');
  const subject = key.subject!;
  const release = store.signOwnResourceAs(key);

  try {
    await publishIssuedAgentProfile(store, {
      subject,
      publicKey: await key.getPublicKey(),
      name,
    });
  } catch (e) {
    // A queued commit would drain later signed by the person, which the
    // server refuses forever.
    store.outbox.discard(subject);
    store.removeResource(subject);
    throw e;
  } finally {
    release();
  }
}
