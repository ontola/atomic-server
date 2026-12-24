import { Agent } from './agent.js';
import { publishIssuedAgentProfile } from './issue-access-agent.js';
import { core } from './ontologies/core.js';
import type { Resource } from './resource.js';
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
  return (await searchGrants(store, agent)).grants;
}

async function searchGrants(
  store: Store,
  agent: string,
  includeTrashed = false,
): Promise<{ grants: AgentGrant[]; more: boolean }> {
  const hits = await Promise.all(
    RIGHTS.map(property =>
      store.search('', {
        filters: { [property]: agent },
        limit: SEARCH_LIMIT,
        includeTrashed,
      }),
    ),
  );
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

export interface RevokeAgentReport {
  revoked: string[];
  failed: { subject: string; reason: string }[];
  /** False when there may be more than search would show. */
  complete: boolean;
}

/**
 * Take `agent` off every resource that grants it, including what it created
 * itself and what is in the Trash. Reports what failed, so a caller never says
 * "revoked" while access remains.
 *
 * One search returns at most {@link SEARCH_LIMIT} hits, so this searches until
 * nothing new turns up. Every resource is tried once: one that fails, or that
 * a lagging index still lists, cannot keep it going. What the person gave goes
 * first, so the key cannot add more in the meantime.
 *
 * `known` are resources to take it off without waiting for the index, such as
 * a grant made a moment ago.
 */
export async function revokeAgent(
  store: Store,
  agent: string,
  { known = [], retryMs = 500 }: { known?: string[]; retryMs?: number } = {},
): Promise<RevokeAgentReport> {
  const report: RevokeAgentReport = { revoked: [], failed: [], complete: true };
  const handled = new Set<string>();

  const revokeFrom = async (subject: string, listed: boolean) => {
    handled.add(subject);

    try {
      if (await removeFromRights(store, subject, agent, listed)) {
        report.revoked.push(subject);
      }
    } catch (e) {
      report.failed.push({
        subject,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  };

  for (const subject of known) await revokeFrom(subject, false);

  let stale = 0;

  for (let round = 0; ; round++) {
    const { grants, more } = await searchGrants(store, agent, true);
    const todo = grants
      .filter(grant => !handled.has(grant.subject))
      .sort((a, b) => Number(isGivenGrant(b)) - Number(isGivenGrant(a)));

    if (todo.length === 0 && !more) return report;

    if (stale >= STALE_ROUNDS || round >= MAX_ROUNDS) {
      report.complete = false;

      return report;
    }

    if (todo.length > 0) {
      stale = 0;
      for (const grant of todo) await revokeFrom(grant.subject, true);
    } else {
      // A full page of what was already handled: the index is behind.
      stale++;
      await new Promise(resolve => setTimeout(resolve, retryMs));
    }
  }
}

/** Whether there was anything to remove. Throws when it is not certain that
 * the server took the agent off. */
async function removeFromRights(
  store: Store,
  subject: string,
  agent: string,
  listed: boolean,
): Promise<boolean> {
  const listing = (resource: Resource) =>
    RIGHTS.filter(property =>
      resource.getSubjects(property).some(id => sameAgent(id, agent)),
    );

  let resource = await store.getResource(subject);

  // The server adds a creator to `write` while applying the commit, so the
  // copy on this device can lack it. Never call that "nothing to remove".
  if (
    listed &&
    listing(resource).length === 0 &&
    store.serverConnected &&
    !store.isUnhostedSubject(subject)
  ) {
    resource = await store.fetchResourceFromServer(subject, {
      noWebSocket: true,
    });
  }

  if (resource.error) throw resource.error;

  const properties = listing(resource);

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
