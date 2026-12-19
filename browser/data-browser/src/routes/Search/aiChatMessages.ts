// @wc-ignore-file
import { useEffect, useState } from 'react';
import {
  commits,
  core,
  dataBrowser,
  unknownSubject,
  useCollection,
  useStore,
  type Store,
} from '@tomic/react';
import { rememberPage, scopeKey } from '@tomic/resource-ui/helpers/chatLog';

/** Chat log pages listed per collection request. */
export const AI_CHAT_PAGE_BATCH = 32;
/** A search session reads the most recent log pages only, this many at a
 *  time. "Search older AI chats" reads the next ones. */
export const AI_CHAT_PAGE_LIMIT = 64;

/** How many collection pages to read for `limit` log pages, and whether
 *  older log pages are left. */
export function historyWindow(totalPages: number, limit: number) {
  const read = Math.min(totalPages, Math.ceil(limit / AI_CHAT_PAGE_BATCH));

  return { read, more: totalPages > read };
}

/** Record the listed pages of the signed-in person's own AI chats, so search,
 *  previews and the chat itself see them as pages of that chat. A page whose
 *  parent is not one of `chats` is never read for search. */
export function rememberChatPages(
  store: Store,
  pages: string[],
  chats: ReadonlySet<string>,
): number {
  let count = 0;

  for (const page of pages) {
    const parent = store.resources.get(page)?.get(core.properties.parent);
    if (typeof parent !== 'string' || !chats.has(parent)) continue;
    rememberPage(store, scopeKey(core.properties.parent, parent), page);
    count++;
  }

  return count;
}

/**
 * Makes saved AI chat messages searchable, not just the pages this session
 * opened. The server does not index chat log text, so the client lists the
 * log pages of the private drive, newest first, and reads at most
 * `AI_CHAT_PAGE_LIMIT` of them until the person asks for older ones. The
 * query text never goes to this collection.
 *
 * Listing starts at the first search and then stays on for as long as the
 * palette is open, so clearing the query does not start it again.
 */
export function useAIChatHistory(
  drive: string | undefined,
  chats: string[],
  searching: boolean,
) {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  const [started, setStarted] = useState(false);
  const [limit, setLimit] = useState(AI_CHAT_PAGE_LIMIT);
  // Bumped when new pages are remembered: `knownPages` is not reactive.
  const [listed, setListed] = useState(0);

  if (searching && !started) setStarted(true);

  const active = started && !!drive && !!agent && chats.length > 0;
  const { collection, ready } = useCollection(
    {
      property: core.properties.isA,
      value: active ? dataBrowser.classes.chatLog : unknownSubject,
      filters: [
        {
          property: 'https://atomicdata.dev/properties/drive',
          value: drive ?? unknownSubject,
        },
      ],
      drive,
      sort_by: commits.properties.createdAt,
      sort_desc: true,
    },
    { pageSize: AI_CHAT_PAGE_BATCH, includeNested: true },
  );
  const span = historyWindow(
    active && ready ? collection.totalPages : 0,
    limit,
  );
  const chatKey = chats.join('\n');

  useEffect(() => {
    if (!active || !ready || collection.value !== dataBrowser.classes.chatLog)
      return;
    let cancelled = false;
    const allowed = new Set(chatKey.split('\n'));

    const read = async () => {
      for (let i = 0; i < span.read && !cancelled; i++) {
        const batch = await collection.getMembersOnPage(i);
        if (cancelled) return;
        await store.getResources(batch);
        if (cancelled) return;
        if (rememberChatPages(store, batch, allowed))
          setListed(count => count + 1);
      }
    };

    // An offline drive can still search the pages it already has.
    void read().catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [store, active, ready, collection, span.read, chatKey]);

  return {
    /** Changes whenever more messages became searchable. */
    listed,
    more: span.more,
    searchOlder: () => setLimit(current => current + AI_CHAT_PAGE_LIMIT),
  };
}
