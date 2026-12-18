import type { Store } from '@tomic/react';
import { useCallback, useSyncExternalStore } from 'react';
import { fetchMemberOf } from './conversationsEndpoint';

const EMPTY: string[] = [];
const REFRESH_MS = 60_000;

function watch(store: Store, agent: string, server: string) {
  const listeners = new Set<() => void>();
  let subjects = EMPTY;
  let pending = false;
  const current = () =>
    store.getAgent()?.subject === agent && store.getServerUrl() === server;

  const refresh = async () => {
    if (pending || !current()) return;
    pending = true;
    const found = await fetchMemberOf(store);
    pending = false;
    if (!current() || !listeners.size) return;
    subjects = found;
    listeners.forEach(listener => listener());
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

export function useConversationMemberships(store: Store, agent?: string) {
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
      ? feed.snapshot()
      : EMPTY;
  });
}
