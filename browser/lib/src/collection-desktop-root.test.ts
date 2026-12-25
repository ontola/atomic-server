import { describe, expect, it, vi } from 'vitest';
import { Agent } from './agent.js';
import { CollectionBuilder } from './collectionBuilder.js';
import { LoroLoader } from './loro-loader.js';
import { collections } from './ontologies/collections.js';
import { commits } from './ontologies/commits.js';
import { core } from './ontologies/core.js';
import { Store } from './store.js';

const HOME = 'https://node.example.com';
const DRIVE = 'atomic:drive';
const CHILD = 'atomic:folder';

/** The Loro history the server sends along with a nested member. */
function childHistory(): string {
  const doc = new LoroLoader.Loro.LoroDoc();
  doc.getMap('properties').set(core.properties.name, 'Folder');
  doc.getMap('properties').set(core.properties.parent, DRIVE);
  doc.commit();

  return Buffer.from(doc.export({ mode: 'snapshot' })).toString('base64');
}

describe('desktop drive root', () => {
  it.each([false, true])(
    'hydrates the page in one signed HTTP request (socket connected: %s)',
    async connected => {
      const store = new Store({
        serverUrl: HOME,
        agent: await Agent.generateNonExtractable(),
        connect: false,
        requireOnlineWrites: true,
      });
      store.setServerConnected(connected);
      const wait = vi
        .spyOn(store, 'waitForServerConnected')
        .mockResolvedValue(false);
      const read = vi.spyOn(store, 'fetchResourceFromServer');
      const requests: Headers[] = [];
      store.injectFetch(async (input, init) => {
        requests.push(new Headers(init?.headers));

        return Response.json([
          {
            '@id': CHILD,
            [core.properties.name]: 'Folder',
            [core.properties.parent]: DRIVE,
            [commits.properties.loroUpdate]: childHistory(),
          },
          {
            '@id': String(input),
            [collections.properties.members]: [CHILD],
            [collections.properties.totalMembers]: 1,
          },
        ]);
      });

      const page = await new CollectionBuilder(store)
        .setDrive('did:ad:drive')
        .setProperty(core.properties.parent)
        .setValue(DRIVE)
        .setIncludeNested(true)
        .buildAndFetch();

      expect(wait).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledWith(
        expect.stringContaining('include_nested=true'),
        { noWebSocket: true },
      );
      expect(await page.getMemberWithIndex(0)).toBe(CHILD);
      expect((await store.getResource(CHILD)).get(core.properties.name)).toBe(
        'Folder',
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.get('x-atomic-signature')).toBeTruthy();
      // Without it the server leaves the children out.
      expect(requests[0]?.get('accept')).toBe(
        'application/ad+json;nested=array',
      );
    },
  );

  it('keeps waiting for a socket for ordinary folders', async () => {
    const store = new Store({
      serverUrl: HOME,
      connect: false,
      requireOnlineWrites: true,
    });
    const wait = vi
      .spyOn(store, 'waitForServerConnected')
      .mockResolvedValue(false);
    const fetch = vi.fn();
    store.injectFetch(fetch);
    await new CollectionBuilder(store)
      .setDrive(DRIVE)
      .setProperty(core.properties.parent)
      .setValue(CHILD)
      .buildAndFetch();
    expect(fetch).not.toHaveBeenCalled();
    expect(wait).toHaveBeenCalledOnce();
  });
});
