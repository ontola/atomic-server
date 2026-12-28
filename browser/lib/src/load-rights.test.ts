import { beforeAll, expect, it, vi } from 'vitest';
import { core } from './index.js';
import { LoroLoader } from './loro-loader.js';
import { Resource } from './resource.js';
import { Store } from './store.js';

const TABLE = 'did:ad:table';
const CREATOR = 'did:ad:agent:creator';
const APP = 'did:ad:agent:app';
const { write, name } = core.properties;

beforeAll(() => LoroLoader.initializeLoro());

/** The server's document, and the copy a browser has from before the server
 *  added the creator to `write`. */
function setup(peer: bigint) {
  const doc = new LoroLoader.Loro.LoroDoc();
  doc.setPeerId(peer);
  doc.getMap('properties').set(name, 'Plants');
  doc.commit();
  const before = doc.export({ mode: 'snapshot' });
  doc
    .getMap('properties')
    .setContainer(write, new LoroLoader.Loro.LoroList())
    .push(CREATOR);
  doc.commit();

  const store = new Store({ serverUrl: 'http://localhost', connect: false });
  store.applyIncoming({
    subject: TABLE,
    loroBytes: before,
    source: 'ws-sub-push',
  });
  const resource = store.getResourceLoading(TABLE);

  const fetched = vi
    .spyOn(store, 'fetchResourceFromServer')
    .mockImplementation(async () => {
      store.applyIncoming({
        subject: TABLE,
        loroBytes: doc.export({ mode: 'snapshot' }),
        source: 'ws-pending-get',
        replaceLoroDocsFromRemote: true,
      });

      return resource;
    });

  /** What the server has after it took the browser's edit. */
  const onServer = () => {
    doc.import(resource.getLoroDoc().export({ mode: 'snapshot' }));

    return (doc.getMap('properties').toJSON() as Record<string, unknown>)[
      write
    ];
  };

  return { resource, fetched, onServer };
}

// Which of two separate lists survives depends on the peer, so both.
it.each([1n, 2n ** 63n])(
  'keeps the creator and the new writer (peer %s)',
  async peer => {
    const { resource, onServer } = setup(peer);

    await resource.loadRights();
    resource.push(write, [APP], true);

    expect(onServer()).toEqual([CREATOR, APP]);
  },
);

it('asks nothing when the rights are here already', async () => {
  const { resource, fetched } = setup(1n);

  await resource.loadRights();
  await resource.loadRights();

  expect(fetched).toHaveBeenCalledOnce();
});

it('asks nothing for a resource the server does not have yet', async () => {
  const { resource, fetched } = setup(1n);
  vi.spyOn(resource, 'hasPendingCommits', 'get').mockReturnValue(true);

  await resource.loadRights();

  expect(fetched).not.toHaveBeenCalled();
});

it('says what went wrong when the server cannot be asked', async () => {
  const { resource, fetched } = setup(1n);
  const failed = new Resource(TABLE);
  failed.error = new Error('No connection');
  fetched.mockResolvedValue(failed);

  await expect(resource.loadRights()).rejects.toThrow('No connection');
});
