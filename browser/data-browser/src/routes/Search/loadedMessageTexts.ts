import { core, type Store } from '@tomic/react';
import {
  knownPages,
  scopeKey,
  toEntryId,
} from '@tomic/resource-ui/helpers/chatLog';
import { textFilter } from '../../helpers/textFilter';
import { entryText, type ChatLine } from './chatMatches';
import type { LoroDoc } from 'loro-crdt';

// Reading a log sorts all its entries and parses their message parts. Keep
// the plain text only for the lifetime of this version of the loaded page.
const linesByPage = new WeakMap<
  LoroDoc,
  { version: string; lines: ChatLine[] }
>();

/** Search and preview only the AI chat pages already in memory: the ones
 *  this session opened, plus the ones the search listed
 *  (`useAIChatHistory`). Each line keeps its entry id, so a search hit can
 *  open the chat at that message. */
export function loadedMessages(store: Store, chat: string): ChatLine[] {
  return knownPages(store, scopeKey(core.properties.parent, chat)).flatMap(
    page => {
      const resource = store.resources.get(page);
      const doc = resource?.getLoroDoc();
      if (!resource || !doc) return [];
      const version = JSON.stringify(doc.frontiers());
      const cached = linesByPage.get(doc);
      if (cached?.version === version) return cached.lines;
      const lines = resource.listChatLogEntries().map(({ key, entry }) => ({
        id: toEntryId(page, key),
        text: entryText(entry),
      }));
      linesByPage.set(doc, { version, lines });

      return lines;
    },
  );
}

export function loadedMessageTexts(store: Store, chat: string): string[] {
  return loadedMessages(store, chat).map(line => line.text);
}

export function chatPreviewText(store: Store, chat: string, query = '') {
  const texts = loadedMessageTexts(store, chat);
  const search = textFilter(query);

  return (
    (search.term && texts.find(search.matchesText)) ||
    texts.findLast(text => text.trim())
  );
}
