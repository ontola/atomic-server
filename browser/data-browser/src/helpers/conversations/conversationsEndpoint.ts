import {
  canonicalIdentifier,
  conversations,
  core,
  isAgentSubject,
  isNotFound,
  withinTime,
  type Resource,
  type Store,
} from '@tomic/react';
import { desktopServers, type DesktopServers } from '../managed/desktopDrive';

const CONVERSATIONS_PATH = '/conversations';

const asked = new Map<string, Promise<boolean>>();

/** A plain request has no timeout of its own, so a server that never answers
 *  would keep the page's network busy for minutes. The store gives up on its
 *  own requests after ten seconds, so this must not outlast that. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Whether the server at `serverUrl` has a `/conversations` endpoint. A server
 * without one answers with its 404, or with a page of HTML (a dev server or
 * a static host that falls back to `index.html`). Asking the store for such a
 * URL logs a console error for every failed parse, which a page-level check
 * (the saas portal e2e) counts as a failure, so this asks with a plain
 * request first, once per server.
 *
 * Anything that is not clearly "no endpoint" counts as one: a 401 for an
 * unsigned request is the endpoint asking for a signature, and a network
 * error is not a reason to stop asking later.
 */
export function hasConversationsEndpoint(
  serverUrl: string,
  path: string,
): Promise<boolean> {
  const url = `${serverUrl}${path}`;
  let known = asked.get(url);

  if (!known) {
    known = probe(url).catch(() => {
      // Could not ask, so do not remember an answer.
      asked.delete(url);

      return true;
    });
    asked.set(url, known);
  }

  return known;
}

async function probe(url: string): Promise<boolean> {
  const response = await fetch(url, {
    headers: { Accept: 'application/ad+json' },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const type = response.headers.get('content-type') ?? '';

  return response.status !== 404 && !type.includes('text/html');
}

/** Forget what was learned about servers. For tests. */
export function resetConversationsEndpointCache(): void {
  asked.clear();
}

/** A plain HTTP request has no time limit of its own. */
const SERVER_DEADLINE_MS = 10_000;
const PARALLEL_READS = 4;

export interface MemberOf {
  /** What each server listed. For one that failed: what it listed before. */
  lists: ReadonlyMap<string, string[]>;
  /** A server did not answer. One without the endpoint is no failure. */
  failed: boolean;
}

const subjectsOf = (lists: MemberOf['lists']) => [
  ...new Set([...lists.values()].flat()),
];

/** The conversations of {@link readMemberOf}, without what went wrong. */
export async function fetchMemberOf(store: Store): Promise<string[]> {
  return subjectsOf((await readMemberOf(store)).lists);
}

/**
 * The conversations the signed-in agent is a member of, on the server in use.
 * The desktop app has more servers than that one: which one is in use depends
 * on the open drive. There this asks every server trusted with the person's
 * drives, and `onFound` gets the answers so far as each one comes in.
 *
 * `before` is what an earlier read found: a server that can't be reached now
 * keeps its part of it.
 */
export async function readMemberOf(
  store: Store,
  before: MemberOf['lists'] = new Map(),
  onFound?: (subjects: string[]) => void,
): Promise<MemberOf> {
  // Offline there is nothing to ask. A request would fail and log two console
  // errors, which a page that is meant to work offline counts as a failure.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { lists: before, failed: true };
  }

  // A guest's identity exists only on this device, so no server has
  // conversations for it.
  const agent = store.getAgent();

  if (agent?.subject && store.isUnhostedDrive(agent.subject)) {
    return { lists: new Map(), failed: false };
  }

  const connected = store.getServerUrl();
  const others = agent?.subject ? desktopServers(store) : undefined;
  // In the order they were asked, so the list does not depend on which server
  // was quickest.
  const lists = new Map<string, string[]>();
  let failed = false;

  const ask = async (origin: string) => {
    if (lists.has(origin)) return;
    lists.set(origin, before.get(origin) ?? []);
    const found = await askServer(store, origin);
    if (store.getAgent() !== agent) return;

    if (!found) {
      failed = true;

      return;
    }

    lists.set(origin, found);
    if (!found.length || !others) return;
    // These rows read from the connected server as they are.
    if (origin === connected) onFound?.(subjectsOf(lists));
    // The answer of a server that only a drive itself names counts while that
    // drive is open, but it does not become the place for conversations.
    const trusted =
      others.known.includes(origin) || (await others.account).includes(origin);

    const show = () => {
      if (origin !== connected) onFound?.(subjectsOf(lists));
    };

    if (trusted && others) await readAt(store, others, origin, found, show);
    else show();
  };

  const askAll = (origins: string[]) => Promise.all(origins.map(ask));

  await Promise.all([
    askAll([connected, ...(others?.known ?? [])]),
    others?.account.then(askAll),
  ]);

  return { lists, failed };
}

/** Undefined when the server did not say, empty when it has no endpoint. */
async function askServer(
  store: Store,
  origin: string,
): Promise<string[] | undefined> {
  try {
    // A server without the endpoint is not worth a store fetch: the client
    // logs every failed parse as a console error.
    if (!(await hasConversationsEndpoint(origin, CONVERSATIONS_PATH))) {
      return [];
    }

    // Always what the server says now: a cached answer predates new
    // conversations, and hides that the server is away.
    const answer = store.fetchResourceFromServer(
      `${origin}${CONVERSATIONS_PATH}`,
      {
        trustedServer: origin === store.getServerUrl() ? undefined : origin,
        noWebSocket: true,
        transient: true,
      },
    );
    const endpoint = await withinTime(answer, SERVER_DEADLINE_MS);
    if (endpoint.error) throw endpoint.error;
    const found = endpoint.get(conversations.properties.conversations);

    return Array.isArray(found) ? (found as string[]) : [];
  } catch (error) {
    return isNotFound(error as Error) ? [] : undefined;
  }
}

/** A conversation is a drive of its own, on the server that listed it. Reads
 *  and messages go there from now on, whatever drive is open. `onPlaced` runs
 *  once that is settled, so that the first read of a row goes there too. */
async function readAt(
  store: Store,
  servers: DesktopServers,
  origin: string,
  found: string[],
  onPlaced: () => void,
): Promise<void> {
  const agent = store.getAgent();
  const connected = origin === store.getServerUrl();
  const here: Resource[] = [];

  const fromOrigin = (subject: string, conversation: string) =>
    withinTime(
      store.fetchResourceFromServer(subject, {
        drive: conversation,
        trustedServer: origin,
        noWebSocket: true,
        transient: true,
      }),
      SERVER_DEADLINE_MS,
    );

  const read = async (subject: string, conversation: string) => {
    const resource = await store.getResource(subject);
    if (!resource.error || connected) return resource;

    // The connected server was asked before this one was known. On its own, so
    // it can't join that read, and an error stays as it is without a flicker.
    const answer = await fromOrigin(subject, conversation);
    if (answer.error || store.getAgent() !== agent) return resource;
    store.applyIncoming({ subject, resource: answer, source: 'http-fetch' });

    return answer;
  };

  const place = async (subject: string) => {
    if (store.isUnhostedDrive(subject)) return;
    if ((servers.hostOf(subject) ?? origin) !== origin) return;

    if (store.getKnownDriveServer(subject)) {
      here.push(await read(subject, subject));

      return;
    }

    const held = store.resources.get(store.normalizeSubject(subject));
    const isConversation = (resource: Resource) =>
      resource.hasClasses(conversations.classes.conversation);
    // Another drive of this person is not a conversation.
    if (held?.isReady() && !held.error && !isConversation(held)) return;
    const root = connected
      ? await store.getResource(subject)
      : await fromOrigin(subject, subject);
    if (root.error || !isConversation(root)) return;
    if (store.getAgent() !== agent) return;
    if (!(await servers.place(subject, origin))) return;

    if (!connected && (!held?.isReady() || held.error))
      store.applyIncoming({ subject, resource: root, source: 'http-fetch' });
    here.push(root);
  };

  const me = canonicalIdentifier(agent?.subject ?? '');

  // Their names are the title of the conversation.
  const readMembers = async (conversation: Resource) => {
    const members = conversation.get(core.properties.read);
    if (!Array.isArray(members)) return;

    for (const member of members) {
      if (
        typeof member === 'string' &&
        isAgentSubject(member) &&
        canonicalIdentifier(member) !== me
      ) {
        await read(member, conversation.subject);
      }
    }
  };

  await inParallel(found, place);
  if (store.getAgent() !== agent) return;
  onPlaced();
  await inParallel(here, readMembers);
}

/** A failure is left to the row, which says that it did not load. The next
 *  refresh tries again. */
async function inParallel<T>(items: T[], run: (item: T) => Promise<void>) {
  const queue = [...items];

  const work = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      await run(next).catch(() => undefined);
    }
  };

  await Promise.all(Array.from({ length: PARALLEL_READS }, work));
}
