import { core, type Store } from '@tomic/react';
import { knownPages, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { textFilter } from '../../helpers/textFilter';
import { entryText } from './chatMatches';

/** Search and preview only the AI chat pages already in memory. */
export function loadedMessageTexts(store: Store, chat: string): string[] {
  return knownPages(store, scopeKey(core.properties.parent, chat)).flatMap(
    page =>
      store.resources
        .get(page)
        ?.listChatLogEntries()
        .map(({ entry }) => entryText(entry)) ?? [],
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
