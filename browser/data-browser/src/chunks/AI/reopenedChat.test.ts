// @wc-ignore-file
import { expect, it } from 'vitest';
import { ai, core, dataBrowser, Store } from '@tomic/react';
import { readReopenedChat } from './reopenedChat';

const OPEN = 'https://open.example';
const OWN = 'https://own.example';
const personal = 'atomic:personal';
const chat = 'atomic:chat';

/** The open drive is on `OPEN`, the personal drive on `server`. */
function storeWith(server: string, isA: string | undefined) {
  const store = new Store({ serverUrl: OPEN, connect: false });
  const asked: string[] = [];
  store.setServerConnected(true);
  store.setDriveServerResolver(drive =>
    drive === personal ? server : undefined,
  );
  store.injectFetch(async input => {
    const { origin } = new URL(String(input));
    asked.push(origin);

    return isA && origin === server
      ? Response.json({ '@id': chat, [core.properties.isA]: [isA] })
      : new Response('not found', { status: 404 });
  });

  return { store, asked };
}

it.each([OPEN, OWN])(
  'reads the chat from the server of the personal drive (%s)',
  async server => {
    const { store, asked } = storeWith(server, ai.classes.aiChat);
    const found = await readReopenedChat(store, chat, personal);
    expect(found.subject).toBe(chat);
    expect(asked).toEqual([server]);
  },
);

it.each([
  ['is gone', undefined],
  ['is something else', dataBrowser.classes.folder],
])('rejects when it %s', async (_what, isA) => {
  const { store } = storeWith(OWN, isA);
  await expect(readReopenedChat(store, chat, personal)).rejects.toThrow();
});
