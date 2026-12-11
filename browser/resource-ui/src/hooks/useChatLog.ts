// @wc-ignore-file
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  commits,
  ResourceEvents,
  unknownSubject,
  useCollection,
  useStore,
} from '@tomic/react';
import type { ChatLogEntry } from '@tomic/react';
import {
  mergePages,
  ONLY_CHAT_LOGS,
  parseEntryId,
  rememberPage,
  scopeKey,
} from '../helpers/chatLog.js';

/**
 * The pages of a chat: the ChatLog resources whose `property` (`parent` for a
 * ChatRoom, `about` for the comments on an item) is `value`. Live through the
 * collection, plus the pages this client made itself, which a collection does
 * not list before the server has answered (or at all, offline).
 */
export function useChatLogPages(
  property: string,
  value: string,
  drive?: string,
  /** Conversations hold sealed messages and no log. */
  enabled = true,
): {
  pages: string[];
  ready: boolean;
  /** Reads the pages again, for example after this client created one. */
  refresh: () => void;
} {
  const store = useStore();
  const scope = scopeKey(property, value);
  const { collection, ready } = useCollection(
    {
      property,
      value: enabled ? value : unknownSubject,
      filters: ONLY_CHAT_LOGS,
      sort_by: commits.properties.createdAt,
      sort_desc: false,
      drive,
    },
    { pageSize: 100, preferServer: true },
  );
  const [state, setState] = useState<{
    scope: string;
    pages: string[];
    loaded: boolean;
  }>({ scope, pages: [], loaded: false });
  const [refreshes, setRefreshes] = useState(0);

  useEffect(() => {
    // `useCollection` swaps its collection one render after the query
    // changed; the old one answers for the previous chat.
    if (!enabled || collection.value !== value) return;
    let cancelled = false;

    const read = async () => {
      let queried: string[];

      try {
        queried = await collection.getAllMembers();
      } catch {
        // The collection changed under us; its next refresh reads again.
        return;
      }

      queried.forEach(page => rememberPage(store, scope, page));

      if (!cancelled) {
        setState({
          scope,
          pages: mergePages(store, scope, queried),
          loaded: true,
        });
      }
    };

    void read();

    return () => {
      cancelled = true;
    };
  }, [collection, store, scope, value, enabled, refreshes]);

  const current = state.scope === scope;
  // A send already has its page locally. Do not make displaying it wait for
  // the collection index (which may still be busy or unavailable offline).
  // Scope changes must never carry pages from the previous chat along.
  const pages = useMemo(
    () => (enabled ? mergePages(store, scope, current ? state.pages : []) : []),
    [store, scope, current, state.pages, enabled],
  );

  return {
    pages,
    ready: !enabled || (ready && current && state.loaded),
    refresh: () => {
      setState(previous => ({
        scope,
        pages: mergePages(
          store,
          scope,
          previous.scope === scope ? previous.pages : [],
        ),
        loaded: previous.scope === scope && previous.loaded,
      }));
      setRefreshes(n => n + 1);
    },
  };
}

/** Observe the Loro versions of the pages, including edits made between render and subscription. */
export function useChatLogRevision(pages: string[]): string {
  const store = useStore();
  const subscribe = useCallback(
    (notify: () => void) => {
      const off = pages.flatMap(page => [
        store.subscribe(page, notify),
        store.getResourceLoading(page).on(ResourceEvents.LocalChange, notify),
      ]);

      return () => off.forEach(unsubscribe => unsubscribe());
    },
    [store, pages],
  );
  const getSnapshot = useCallback(
    () =>
      JSON.stringify(
        pages.map(page => [
          page,
          store.getResourceLoading(page).getLoroDoc()?.frontiers(),
        ]),
      ),
    [store, pages],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** The entry behind an entry id (and its page changing under it), if loaded. */
export function useChatLogEntry(id: string): {
  entry: ChatLogEntry | undefined;
  key: string | undefined;
  page: string | undefined;
} {
  const store = useStore();
  const parsed = parseEntryId(id);
  const page = parsed?.page;
  useChatLogRevision(page ? [page] : NO_PAGES);
  const entry = parsed
    ? store.getResourceLoading(parsed.page).getChatLogEntry(parsed.key)
    : undefined;

  return { entry, key: parsed?.key, page };
}

const NO_PAGES: string[] = [];

/**
 * The entry keys the pages hold, each once: one key on two pages (two peers
 * migrated the same message) is one message.
 */
export function useChatLogKeys(pages: string[]): ReadonlySet<string> {
  const store = useStore();
  const revision = useChatLogRevision(pages);
  const [keys, setKeys] = useState<ReadonlySet<string>>(NO_KEYS);

  useEffect(() => {
    let cancelled = false;

    void Promise.all(pages.map(page => store.getResource(page))).then(
      resources => {
        if (cancelled) return;
        const next = new Set<string>();

        for (const page of resources) {
          if (page.error) continue;

          for (const { key } of page.listChatLogEntries()) next.add(key);
        }

        setKeys(next);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [store, pages, revision]);

  return pages.length === 0 ? NO_KEYS : keys;
}

const NO_KEYS: ReadonlySet<string> = new Set();

/** How many messages the pages hold in all. */
export function useChatLogCount(pages: string[]): number {
  return useChatLogKeys(pages).size;
}
