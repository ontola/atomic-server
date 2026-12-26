import type { Store } from '@tomic/react';
import { useCallback, useSyncExternalStore } from 'react';
import { readMemberOf, type MemberOf } from './conversationsEndpoint';

/** Set when a server that may have conversations could not be read. */
type Failure = 'failed' | 'retrying' | undefined;

const EMPTY: string[] = [];
const REFRESH_MS = 60_000;

function watch(store: Store, agent: string, server: string) {
  const listeners = new Set<() => void>();
  let subjects = EMPTY;
  let lists: MemberOf['lists'] = new Map();
  let failed = false;
  let pending = false;
  const current = () =>
    store.getAgent()?.subject === agent && store.getServerUrl() === server;

  const publish = (next: string[]) => {
    if (!current() || !listeners.size) return;
    subjects = next;
    listeners.forEach(listener => listener());
  };

  const refresh = async () => {
    if (pending || !current()) return;
    pending = true;
    if (failed) publish(subjects);
    // A slow server doesn't hold up the others, nor empty the list meanwhile.
    const found = await readMemberOf(store, lists, some =>
      publish([...new Set([...subjects, ...some])]),
    );
    pending = false;
    ({ lists, failed } = found);
    publish([...new Set([...lists.values()].flat())]);
  };

  const timer = setInterval(refresh, REFRESH_MS);
  window.addEventListener('focus', refresh);
  window.addEventListener('online', refresh);
  void refresh();

  return {
    agent,
    server,
    listeners,
    snapshot: () => subjects,
    failure: (): Failure =>
      failed ? (pending ? 'retrying' : 'failed') : undefined,
    refresh,
    stop() {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    },
  };
}

// A Store has one active identity. Keep a single live server response for the
// sidebar, full page and command palette, only as long as someone uses it.
const active = new WeakMap<Store, ReturnType<typeof watch>>();

function useFeed<T>(
  store: Store,
  agent: string | undefined,
  read: (feed: ReturnType<typeof watch>) => T,
  otherwise: T,
): T {
  const server = store.getServerUrl();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!agent) return () => {};
      let feed = active.get(store);

      if (!feed || feed.agent !== agent || feed.server !== server) {
        feed?.stop();
        feed = watch(store, agent, server);
        active.set(store, feed);
      }

      feed.listeners.add(listener);

      return () => {
        feed.listeners.delete(listener);

        if (!feed.listeners.size && active.get(store) === feed) {
          feed.stop();
          active.delete(store);
        }
      };
    },
    [store, agent, server],
  );

  return useSyncExternalStore(subscribe, () => {
    const feed = active.get(store);

    return feed && feed.agent === agent && feed.server === server
      ? read(feed)
      : otherwise;
  });
}

export const useConversationMemberships = (store: Store, agent?: string) =>
  useFeed(store, agent, feed => feed.snapshot(), EMPTY);

/** Undefined when every server that was asked for conversations answered. */
export function useConversationsFailure(store: Store, agent?: string) {
  const failure = useFeed(store, agent, feed => feed.failure(), undefined);

  return (
    failure && {
      busy: failure === 'retrying',
      retry: () => void active.get(store)?.refresh(),
    }
  );
}
