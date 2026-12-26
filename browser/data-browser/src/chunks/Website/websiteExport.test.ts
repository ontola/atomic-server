// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { Store } from '@tomic/lib';
import type { WebsiteConfigV1 } from './convertWebsite';
import { starterWebsite } from './starterWebsite';
import {
  RENDERERS,
  buildWebsiteArtifact,
  readWebsiteVersion,
} from './websiteExport';

const hosted = vi.hoisted(() => ({ package: {} as unknown }));

vi.mock('./hostingClient', () => ({
  hostingRequest: async (_s: unknown, _p: string, path?: string) =>
    path ? hosted.package : { state: { versions: { one: 5 }, history: [] } },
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
