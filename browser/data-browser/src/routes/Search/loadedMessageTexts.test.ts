import { core, type Store } from '@tomic/react';
import { rememberPage, scopeKey } from '@tomic/resource-ui/helpers/chatLog';
import { LoroDoc } from 'loro-crdt';
import { expect, it, vi } from 'vitest';
import { loadedMessages, loadedMessageTexts } from './loadedMessageTexts';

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

it('addresses each line by its log entry, so a hit opens at that message', () => {
  const doc = new LoroDoc();
  const store = {
    resources: new Map([
      [
        'log',
        {
          getLoroDoc: () => doc,
          listChatLogEntries: () => [
            { key: 'k1', entry: { t: 'First' } },
            { key: 'k2', entry: { t: 'Second' } },
          ],
        },
      ],
    ]),
    normalizeSubject: (s: string) => s,
  } as unknown as Store;
  rememberPage(store, scopeKey(core.properties.parent, 'chat2'), 'log');

  expect(loadedMessages(store, 'chat2')).toEqual([
    { id: 'log#k1', text: 'First' },
    { id: 'log#k2', text: 'Second' },
  ]);
});
