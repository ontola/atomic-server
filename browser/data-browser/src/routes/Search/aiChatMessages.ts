// @wc-ignore-file
import { useEffect, useMemo, useState } from 'react';
import {
  commits,
  core,
  dataBrowser,
  unknownSubject,
  useCollection,
  useResources,
  useStore,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  knownPages,
  scopeKey,
  toEntryId,
} from '@tomic/resource-ui/helpers/chatLog';
import { isUnavailableResource } from '@tomic/resource-ui/helpers/unavailableResources';
import { useStableSubjects } from '../../hooks/useStableSubjects';
import { entryText, type ChatLine } from './chatMatches';

/** Index visible text only. An entry can appear on two pages after migration. */
// A snapshot changes on edits and deletes. Reuse unchanged pages when the
// next batch arrives or the palette reopens, without retaining old snapshots.
const cachedLines = new WeakMap<object, ChatLine[]>();

function pageLines(page: Resource, store?: Store) {
  const snapshot = store?.getResourceSnapshot(page.subject);
  const cached = snapshot && cachedLines.get(snapshot);
  if (cached) return cached;

  const lines: ChatLine[] = [];

  for (const { key, entry } of page.listChatLogEntries()) {
    if (entry.role !== 'assistant' && entry.role !== 'user') continue;
    const text = entryText(entry);
    if (!text.trim()) continue;
    lines.push({
      id: toEntryId(page.subject, key),
      at: entry.c,
      role: entry.role,
      text,
    });
  }

  if (snapshot) cachedLines.set(snapshot, lines);

  return lines;
}

export function chatLines(pages: Resource[], store?: Store): ChatLine[] {
  const lines: ChatLine[] = [];
  const seen = new Set<string>();

  for (const page of pages) {
    for (const line of pageLines(page, store)) {
      const key = line.id.slice(line.id.lastIndexOf('#') + 1);
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }

  return lines.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
}

/**
 * The launcher has its own Store, so it cannot rely on pages opened by the
 * main window. List log pages in batches in the private drive, once per
 * search session. The query text never goes to this collection. Only read
 * entries of the signed-in user's listed AI chats.
 */
export function useAIChatMessages(
  drive: string | undefined,
  chats: string[],
  enabled: boolean,
  scope?: string,
) {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  const active = !!drive && !!agent && enabled && chats.length > 0;
  const { collection, ready } = useCollection(
    {
      property: core.properties.isA,
      value: active ? dataBrowser.classes.chatLog : unknownSubject,
      filters: [
        ...(scope ? [{ property: core.properties.parent, value: scope }] : []),
        {
          property: 'https://atomicdata.dev/properties/drive',
          value: drive ?? unknownSubject,
        },
      ],
      drive,
      sort_by: commits.properties.createdAt,
      sort_desc: true,
    },
    { pageSize: 32, includeNested: true },
  );
  const [discovered, setDiscovered] = useState<{
    drive: string;
    agent: string;
    pages: string[];
  }>();

  useEffect(() => {
    if (!active || !ready || collection.value !== dataBrowser.classes.chatLog)
      return;
    let cancelled = false;

    const read = async () => {
      const pages: string[] = [];

      for (let i = 0; i < collection.totalPages && !cancelled; i++) {
        const batch = await collection.getMembersOnPage(i);
        if (cancelled) return;
        await store.getResources(batch);
        if (cancelled) return;
        pages.push(...batch);
        setDiscovered({ drive, agent, pages: [...pages] });
      }

      if (!cancelled && pages.length === 0)
        setDiscovered({ drive, agent, pages });
    };

    // An offline drive can still search the pages it already has.
    void read().catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [store, agent, drive, active, ready, collection]);

  const pages = useStableSubjects(
    active
      ? [
          ...new Set([
            ...(discovered &&
            discovered.drive === drive &&
            discovered.agent === agent
              ? discovered.pages
              : []),
            ...chats.flatMap(chat =>
              knownPages(store, scopeKey(core.properties.parent, chat)),
            ),
          ]),
        ]
      : [],
  );
  const resources = useResources(pages);

  return useMemo(() => {
    const byChat = new Map<string, Resource[]>();
    const allowed = new Set(chats);

    for (const page of resources.values()) {
      if (
        page.loading ||
        page.error ||
        isUnavailableResource(store, drive, page)
      )
        continue;
      const parent = page.get(core.properties.parent);
      if (typeof parent !== 'string' || !allowed.has(parent)) continue;
      const group = byChat.get(parent) ?? [];
      group.push(page);
      byChat.set(parent, group);
    }

    return new Map(
      [...byChat].map(([chat, group]) => [chat, chatLines(group, store)]),
    );
  }, [store, drive, chats, resources]);
}
