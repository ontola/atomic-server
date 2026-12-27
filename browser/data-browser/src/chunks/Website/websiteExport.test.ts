// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { Resource, Store } from '@tomic/lib';
import type { WebsiteConfigV1 } from './convertWebsite';
import { starterWebsite } from './starterWebsite';
import {
  RENDERERS,
  buildWebsiteArtifact,
  readWebsiteVersion,
  saveWebsiteRelease,
} from './websiteExport';

const hosted = vi.hoisted(() => ({
  package: {} as unknown,
  request: vi.fn(),
}));

vi.mock('./hostingClient', () => ({
  hostingRequest: async (
    _s: unknown,
    _p: string,
    path?: string,
    body?: unknown,
  ) =>
    body
      ? hosted.request(body)
      : path
        ? hosted.package
        : { state: { versions: { one: 5 }, history: [] } },
}));
vi.mock('./websiteModel', async importOriginal => ({
  ...(await importOriginal<typeof import('./websiteModel')>()),
  assertPrivateWebsiteParent: async () => undefined,
  readWebsite: async () => undefined,
}));

const store = {} as Store;

const read = (files: object, metadata: object) => {
  hosted.package = {
    version: 1,
    files,
    assets: { 'assets/a.webp': 'aa' },
    metadata: { project: 'site', ...metadata },
  };

  return readWebsiteVersion(store, 'site', 'one');
};

it('reads a published version of this renderer', async () => {
  const draft = await buildWebsiteArtifact(
    { normalizeSubject: (s: string) => s } as Store,
    'site',
    { ...starterWebsite('Bakery'), buildingSince: 1 },
  );
  expect(draft.problems).toEqual([]);
  // That it is being made is not something to publish.
  expect(draft.config).not.toHaveProperty('buildingSince');

  const version = await read(draft.files, draft);
  expect(version).toMatchObject({
    renderer: RENDERERS.pages,
    title: 'Bakery',
    pages: [{ file: 'index.html', path: '/', title: 'Bakery' }],
    files: draft.files,
    assets: { 'assets/a.webp': { hash: 'aa', mimeType: 'image/webp' } },
    createdAt: new Date(5).toISOString(),
  });
});

it('still reads a version of the first renderer', async () => {
  const config: WebsiteConfigV1 = {
    version: 1,
    title: 'Old bakery',
    description: '',
    language: 'en',
    accent: '#000000',
    background: '#ffffff',
    font: 'sans',
    css: '',
    pages: [
      { path: '/', title: 'Home', documents: [], tables: [] },
      { path: '/about/', title: 'About', documents: [], tables: [] },
    ],
  };
  const files = { 'index.html': 'a', 'about/index.html': 'b' };

  expect(
    await read(files, { renderer: 'atomic-static-v1', config }),
  ).toMatchObject({
    title: 'Old bakery',
    pages: [
      { file: 'index.html' },
      { file: 'about/index.html', path: '/about/' },
    ],
    files,
  });
  await expect(read(files, { renderer: 'other', config })).rejects.toThrow(
    'compatible',
  );
});

it('records in a version what it shows, without the names', async () => {
  const signedIn = {
    normalizeSubject: (s: string) => s,
    getAgent: () => ({ subject: 'me' }),
  } as unknown as Store;
  const draft = await buildWebsiteArtifact(
    signedIn,
    'site',
    starterWebsite('Bakery'),
  );
  await saveWebsiteRelease(
    signedIn,
    'drive',
    { subject: 'site', canWrite: async () => true } as unknown as Resource,
    { ...draft, shown: [{ kind: 'table', subject: 'a', title: 'Salaries' }] },
  );

  expect(hosted.request.mock.calls[0][0].metadata.shown).toEqual([
    { kind: 'table', subject: 'a' },
  ]);
});
