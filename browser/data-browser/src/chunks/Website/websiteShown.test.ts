// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import {
  AtomicError,
  commits,
  core,
  ErrorType,
  Resource,
  server,
  type HistoryAttribution,
  type Store,
} from '@tomic/react';
import type { ShownItem } from './websiteContent';
import { itemsToConfirm, publishedItems } from './websiteShown';

const ME = `did:ad:agent:${'A'.repeat(43)}=`;
const AGENT = `did:ad:agent:${'B'.repeat(43)}=`;
const LAST = 'c2ln';

let resources: Map<string, Resource>;
let signer: string | undefined;
let verified: boolean;
let maker: string | undefined;
let complete: boolean;
let website: Resource;

const store = {
  getAgent: () => ({ subject: ME }),
  getDrive: () => 'did:ad:home',
  getResource: async (subject: string) => {
    const found = resources.get(subject);
    if (found) return found;
    const missing = new Resource(subject);
    missing.error = new AtomicError('No', ErrorType.Unauthorized);

    return missing;
  },
  getHistoryAttribution: async () =>
    ({
      complete,
      attributions: [
        // By its own clock the newest, but not what the website is now.
        { signer: ME, signature: 'b2xk', verified: true, createdAt: 9 },
        ...(signer
          ? [{ signer, signature: LAST, verified, createdAt: 5 }]
          : []),
      ],
    }) as unknown as HistoryAttribution,
} as unknown as Store;

function add(name: string, parent?: string, isA: string[] = []) {
  const resource = new Resource(`did:ad:${name}`);
  resource.applyHydratedValues([
    [core.properties.isA, isA],
    ...(parent
      ? ([[core.properties.parent, `did:ad:${parent}`]] as const)
      : []),
  ] as never);
  resource.loading = false;
  resources.set(resource.subject, resource);

  return resource;
}

const item = (name: string, more: Partial<ShownItem> = {}): ShownItem => ({
  kind: 'resource',
  subject: `did:ad:${name}`,
  title: name,
  ...more,
});
const asked = async (
  shown: ShownItem[],
  online?: Parameters<typeof itemsToConfirm>[3],
) =>
  (await itemsToConfirm(store, website, shown, online)).map(
    ({ title, elsewhere }) => [title, elsewhere],
  );

beforeEach(() => {
  resources = new Map();
  signer = ME;
  verified = true;
  maker = ME;
  complete = true;
  add('home', undefined, [server.classes.drive]);
  add('away', undefined, [server.classes.drive]);
  add('folder', 'home');
  add('shared', 'away');
  add('menu', 'folder');
  add('team', 'shared');
  add('lost', 'unreadable');
  website = add('site', 'home');
  website.applyHydratedValues([
    [commits.properties.lastCommit, `did:ad:commit:${LAST}`],
  ]);
  website.getCreatedBy = () => maker;
});

it('asks nothing about the own drive on a website of the person', async () => {
  expect(await asked([item('menu'), item('home')])).toEqual([]);
});

it('asks about another drive, and about what may be in one', async () => {
  // A stored drive stays behind when a folder moves, so it settles nothing.
  resources
    .get('did:ad:lost')!
    .applyHydratedValues([
      ['https://atomicdata.dev/properties/drive', 'did:ad:home'],
    ]);

  expect(
    await asked([
      item('menu'),
      item('team'),
      item('lost'),
      item('gone'),
      item('blob', { document: 'did:ad:menu' }),
      item('photo', { document: 'did:ad:team' }),
    ]),
  ).toEqual([
    ['team', true],
    ['lost', true],
    ['gone', true],
    ['photo', true],
  ]);
});

it.each<[string, () => void]>([
  ['someone else made it', () => (maker = AGENT)],
  ['nobody knows who made it', () => (maker = undefined)],
  ['someone else changed it', () => (signer = AGENT)],
  ['nobody knows who changed it', () => (signer = undefined)],
  ['the server did not keep every change', () => (complete = false)],
  ['the signature does not hold', () => (verified = false)],
])('asks about everything new when %s', async (_, change) => {
  change();

  expect(await asked([item('menu'), item('team')])).toEqual([
    ['team', true],
    ['menu', false],
  ]);
});

it('does not ask again about what is online, in the same way', async () => {
  signer = AGENT;
  const shown = [item('menu'), item('team')];

  expect(await asked(shown, [item('team')])).toEqual([['menu', false]]);
  expect(await asked(shown, shown)).toEqual([]);
  // Only its name was there.
  expect(await asked([item('team')], [item('team', { kind: 'name' })])).toEqual(
    [['team', true]],
  );
});

it('knows nothing of a version that did not record what it shows', () => {
  expect(publishedItems(undefined)).toBeUndefined();
  expect(publishedItems([{ kind: 'table', subject: 'a' }, null])).toEqual([
    { kind: 'table', subject: 'a' },
  ]);
});
