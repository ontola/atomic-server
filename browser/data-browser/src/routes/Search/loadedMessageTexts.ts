import { core, type Store } from '@tomic/react';
import { knownPages, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { textFilter } from '../../helpers/textFilter';
import { entryText } from './chatMatches';
import type { LoroDoc } from 'loro-crdt';

// Reading a log sorts all its entries and parses their message parts. Keep
// the plain text only for the lifetime of this version of the loaded page.
const textByPage = new WeakMap<LoroDoc, { version: string; texts: string[] }>();

/** Search and preview only the AI chat pages already in memory. */
export function loadedMessageTexts(store: Store, chat: string): string[] {
  return knownPages(store, scopeKey(core.properties.parent, chat)).flatMap(
    page => {
      const resource = store.resources.get(page);
      const doc = resource?.getLoroDoc();
      if (!resource || !doc) return [];
      const version = JSON.stringify(doc.frontiers());
      const cached = textByPage.get(doc);
      if (cached?.version === version) return cached.texts;
      const texts = resource
        .listChatLogEntries()
        .map(({ entry }) => entryText(entry));
      textByPage.set(doc, { version, texts });

      return texts;
    },
  );
}

export function chatPreviewText(store: Store, chat: string, query = '') {
  const texts = loadedMessageTexts(store, chat);
  const search = textFilter(query);

  return (
    (search.term && texts.find(search.matchesText)) ||
    texts.findLast(text => text.trim())
  );
}
