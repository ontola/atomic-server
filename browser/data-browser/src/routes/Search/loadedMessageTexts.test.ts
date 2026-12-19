import { core, type Store } from '@tomic/react';
import { rememberPage, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { LoroDoc } from 'loro-crdt';
import { expect, it, vi } from 'vitest';
import { loadedMessageTexts } from './loadedMessageTexts';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

it('reuses unchanged chat text and drops it on edits or eviction', () => {
  const doc = new LoroDoc();
  const message = doc.getText('message');
  message.insert(0, 'Draft');
  doc.commit();
  const read = vi.fn(() => [{ entry: { t: message.toString() } }]);
  const resources = new Map([
    ['page', { getLoroDoc: () => doc, listChatLogEntries: read }],
  ]);
  const store = {
    resources,
    normalizeSubject: (s: string) => s,
  } as unknown as Store;
  rememberPage(store, scopeKey(core.properties.parent, 'chat'), 'page');

  expect(loadedMessageTexts(store, 'chat')).toEqual(['Draft']);
  expect(loadedMessageTexts(store, 'chat')).toEqual(['Draft']);
  expect(read).toHaveBeenCalledTimes(1);
  message.insert(5, ' v2');
  doc.commit();
  expect(loadedMessageTexts(store, 'chat')).toEqual(['Draft v2']);
  resources.clear();
  expect(loadedMessageTexts(store, 'chat')).toEqual([]);
  expect(read).toHaveBeenCalledTimes(2);
});
