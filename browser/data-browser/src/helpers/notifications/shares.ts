// @wc-ignore-file
// What others shared with the person by their Atomic ID. The server that has
// the thing keeps who was added to what, as nothing of the person's own points
// at it (`lib/src/host/shares.rs`); this asks it. It goes in the Inbox, never
// on their lists: opening the notification does that (`openShared`).
import { core, server, signRequest, type Store } from '@tomic/react';
import { sameDrive } from '../driveSubjects';
import { desktopServers } from '../managed/desktopDrive';

export interface Share {
  subject: string;
  /** Empty when it has none. */
  name: string;
  by: string;
  /** When (ms). */
  at: number;
  /** The commit that did it: the source of its Notification. */
  commit: string;
}

const DEADLINE_MS = 10_000;

/** Servers without the endpoint, not to ask again in this page load. */
const without = new Set<string>();

/**
 * What the servers this app asks for conversations say was shared with the
 * person, without what is on their lists already: an invite they accepted, or a
 * notification they opened on another device. Empty when nobody answers.
 */
export async function fetchShares(
  store: Store,
  privateDrive: string,
): Promise<Share[]> {
  const agent = store.getAgent();

  // A guest exists only on this device; offline there is nobody to ask.
  if (
    !agent?.subject ||
    store.isUnhostedDrive(agent.subject) ||
    navigator.onLine === false
  )
    return [];

  const others = desktopServers(store);
  const origins = new Set([
    // Only once it accepted this account: it would answer with an error.
    ...(store.serverConnected ? [store.getServerUrl()] : []),
    ...(others?.known ?? []),
    ...((await others?.account.catch(() => [])) ?? []),
  ]);
  const answers = await Promise.all(
    [...origins].map(origin => ask(origin, store)),
  );
  const shares = answers.flat();
  if (!shares.length || store.getAgent() !== agent) return [];

  const home = await store.getResource(privateDrive).catch(() => undefined);
  if (!home || home.error) return [];

  const listed = [
    core.properties.sharedWithMe,
    server.properties.drives,
  ].flatMap(list => (home.get(list) as string[] | undefined) ?? []);

  return shares.filter(
    share => !listed.some(subject => sameDrive(subject, share.subject)),
  );
}

async function ask(origin: string, store: Store): Promise<Share[]> {
  if (without.has(origin)) return [];

  try {
    const url = `${origin}/shared-with-me`;
    const headers = await signRequest(url, store.getAgent()!, {
      Accept: 'application/json',
    });
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    const type = response.headers.get('content-type') ?? '';

    // An older server, or a static host that answers with its page.
    if (response.status === 404 || type.includes('text/html')) {
      without.add(origin);
    }

    if (!response.ok || !type.includes('json')) return [];

    return ((await response.json()) as { shares?: Share[] }).shares ?? [];
  } catch {
    return [];
  }
}
