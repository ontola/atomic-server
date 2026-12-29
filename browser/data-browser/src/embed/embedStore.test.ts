// @vitest-environment jsdom
// @wc-ignore-file
import { expect, it, vi } from 'vitest';
import toast from 'react-hot-toast';
import {
  core,
  dataBrowser,
  enableLoro,
  encodeB64,
  server,
  Store,
  type NativeChannel,
} from '@tomic/react';
import { fetchPluginList } from '../components/CustomViewProvider';
import { hasBasicInstanceHandler } from '../components/forms/NewForm/useNewResourceUI';
import {
  adoptDriveOf,
  applyHostChanges,
  createEmbedStore,
  registerEmbedActions,
} from './embedStore';

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

const AGENT = 'atomic:agent:pZyZYvKoOcwczHXJoYvYctgrHXn2pZ7qfeWMyoUfQ_8';
const DRIVE = 'atomic:50cViRzEn58gVUYWYypS4CRIFwx4AvFVtNjxLMCc5tg4p0DLZmnD2YV';
const driveJsonAd = JSON.stringify({
  '@id': DRIVE,
  [core.properties.isA]: [server.classes.drive],
  [core.properties.name]: "Tester's Drive",
});

/** The app's side, as `atomic_lib::host::embed` answers: it signs a commit
 * of its agent and refuses anything else. */
function host() {
  const refused: string[] = [];
  const channel: NativeChannel = {
    async call(method, args) {
      switch (method) {
        case 'init':
          return true;
        case 'agent':
          return AGENT;
        case 'sign':
          refused.push(args[0] as string);
          throw new Error('only commits are signed');
        case 'getResourcesWithSnapshots':
          return (args[0] as string[]).map(s => ({
            jsonAd: s === DRIVE ? driveJsonAd : null,
            snapshot: null,
          }));
        case 'query':
          return { subjects: [], resources: [], count: 0 };
        case 'outboxEntries':
          return [];
        default:
          return null;
      }
    },
  };

  return { channel, refused };
}

// Seen on a fresh account: the drive page showed its raw subject and "Empty",
// with "[Auth] cookie installation failed: only commits are signed" in the log.
it('makes no auth cookie and never asks the host to sign a request', async () => {
  const { channel, refused } = host();
  const { store } = await createEmbedStore(channel);

  expect(store.getAgent()?.subject).toBe(AGENT);
  expect(store.noServer).toBe(true);

  const drive = await store.getResource(DRIVE);
  // What the drive page's plugin lookup does on its second pass.
  await store.fetchResourceFromServer(DRIVE);
  await new Promise(r => setTimeout(r, 20));

  expect(drive.error).toBeUndefined();
  expect(store.getResourceLoading(DRIVE).get(core.properties.name)).toBe(
    "Tester's Drive",
  );
  expect(refused).toEqual([]);
  expect(document.cookie).not.toContain('atomic_session');
});

it('lists no server plugins, without signing a request', async () => {
  const { channel, refused } = host();
  const { store } = await createEmbedStore(channel);
  const [views, manifests] = await fetchPluginList(store, DRIVE);

  expect(views.size).toBe(0);
  expect(manifests.size).toBe(0);
  expect(refused).toEqual([]);
});

it('makes a document, folder or chat room without a form, like the web app', () => {
  registerEmbedActions();

  for (const c of [
    dataBrowser.classes.documentV2,
    dataBrowser.classes.folder,
    dataBrowser.classes.chatroom,
  ]) {
    expect(hasBasicInstanceHandler(c)).toBe(true);
  }
});

// A table lists its rows by parent and class, which the host answers from its
// per-drive index. The page had no current drive, so it never asked and the
// table looked empty.
it('follows the drive of what it shows, so a table can ask for its rows', async () => {
  const TABLE = `${DRIVE}-table`;
  const channel: NativeChannel = {
    async call(method, args) {
      switch (method) {
        case 'init':
          return true;
        case 'agent':
          return AGENT;
        case 'getResourcesWithSnapshots':
          return (args[0] as string[]).map(s => ({
            jsonAd:
              s === DRIVE
                ? driveJsonAd
                : s === TABLE
                  ? JSON.stringify({
                      '@id': TABLE,
                      [core.properties.isA]: [dataBrowser.classes.table],
                      [core.properties.name]: 'Tasks',
                      [core.properties.parent]: DRIVE,
                    })
                  : null,
            snapshot: null,
          }));
        case 'outboxEntries':
          return [];
        default:
          return null;
      }
    },
  };
  const { store } = await createEmbedStore(channel);

  expect(store.getDrive()).toBeFalsy();
  await adoptDriveOf(store, TABLE);
  expect(store.getDrive()).toBe(DRIVE);
});

// The first message of a meeting chat starts a ChatLog page. On the other
// device the page was synced into the host but never into the open chat,
// which only read resources it already held.
it('reads a changed resource the page does not hold yet', async () => {
  const applied: string[] = [];
  const store = {
    resources: new Map<string, { error?: Error }>([['held', {}]]),
    applyIncoming: (change: { subject: string }) => {
      applied.push(change.subject);

      return 'applied' as const;
    },
  };
  const db = {
    getLoroSnapshot: async (s: string) =>
      s === 'gone' ? null : Uint8Array.of(1),
  };

  await applyHostChanges(store, db, ['held', 'new-page', 'gone']);
  expect(applied).toEqual(['held', 'new-page']);

  // A bulk sync is not read into the page, only what it already shows.
  applied.length = 0;
  const many = Array.from({ length: 100 }, (_, i) => `n${i}`);
  await applyHostChanges(store, db, ['held', ...many]);
  expect(applied).toEqual(['held']);
});

// A table opened while its drive was still syncing asked for its row class
// before the app had it. The class came in later, but nothing named it, so the
// table stayed without columns, also when it was opened again in this page.
it('asks again for what the app did not have, whatever it says changed', async () => {
  const LATE = `${DRIVE}-late`;
  await enableLoro();
  const { channel } = host();
  const { store, db } = await createEmbedStore(channel);
  expect((await store.getResource(LATE)).error).toBeDefined();

  const source = new Store({ serverUrl: 'https://example.com' });
  const late = await source.newResource({
    subject: LATE,
    noParent: true,
    propVals: { [core.properties.name]: 'Chore' },
  });
  const snapshot = encodeB64(late.getLoroDoc()!.export({ mode: 'snapshot' }));
  const call = channel.call;
  channel.call = async (method, args) =>
    method === 'getLoroSnapshot' && args[0] === LATE
      ? snapshot
      : call(method, args);

  await applyHostChanges(store, db, [DRIVE]);
  const found = store.getResourceLoading(LATE);
  expect(found.error).toBeUndefined();
  expect(found.get(core.properties.name)).toBe('Chore');
});

// Seen in the app: New > Document on a drive the person may only read did
// nothing at all. Nobody listened to the store's errors in the page.
it('says that a drive is read-only when making something in it is refused', async () => {
  const error = vi.spyOn(toast, 'error').mockReturnValue('id');
  // Any signature will do: this host refuses before it looks at one.
  const signature = encodeB64(new Uint8Array(64));
  const { channel } = host();
  const { store } = await createEmbedStore({
    async call(method, args) {
      switch (method) {
        case 'publicKey':
          return AGENT.replace('atomic:agent:', '');
        case 'sign':
        case 'signBytes':
          return signature;
        case 'applyCommit':
          throw new Error('You can only read this, so nothing was changed.');
        default:
          return channel.call(method, args);
      }
    },
  });
  await enableLoro();
  const page = await store.newResource({
    isA: dataBrowser.classes.documentV2,
    parent: DRIVE,
    propVals: { [core.properties.name]: 'Document' },
  });

  await expect(page.save()).rejects.toThrow('You can only read this');
  expect(error).toHaveBeenCalledWith(
    'You can only read this, so nothing was changed.',
    { id: 'read-only' },
  );
});
