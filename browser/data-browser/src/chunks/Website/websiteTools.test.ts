import { beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import type { ChatWork } from '../AI/chatWork';
import type { WebsiteProblem } from './cleanWebsite';
import type { WebsiteConfig } from './websiteModel';
import { websiteTools } from './websiteTools';

const state = vi.hoisted(() => ({
  config: undefined as unknown,
  problems: [] as unknown[],
  wide: [] as unknown[],
  /** The server cannot be reached. */
  offline: false,
}));
const config = () => state.config as WebsiteConfig;

vi.mock('./websiteModel', async importOriginal => {
  const original = await importOriginal<typeof import('./websiteModel')>();

  return {
    ...original,
    createWebsite: async (_s: unknown, _d: string, made: WebsiteConfig) => {
      state.config = original.websiteConfigSchema.parse(made);
      if (state.offline) throw new original.WebsiteSavePendingError(SITE);

      return { subject: SITE };
    },
    readWebsite: async () => ({ config: state.config }),
    updateWebsite: async (
      _s: unknown,
      _d: string,
      _r: unknown,
      change: (current: WebsiteConfig) => WebsiteConfig,
    ) => {
      state.config = original.websiteConfigSchema.parse(change(config()));
      if (state.offline) throw new original.WebsiteSavePendingError(SITE);

      return state.config;
    },
    setWebsiteBuilding: async (
      _s: unknown,
      _d: string,
      _w: string,
      buildingSince?: number,
    ) => {
      state.config = { ...config(), buildingSince };
      if (state.offline) throw new original.WebsiteSavePendingError(SITE);
    },
  };
});
vi.mock('./websiteExport', () => ({
  buildWebsiteArtifact: async () => ({ problems: state.problems }),
}));
vi.mock('./websiteWidth', () => ({
  checkWebsiteWidth: async () => state.wide,
}));

const SITE = 'did:ad:site';
const broken: WebsiteProblem = {
  level: 'error',
  file: 'index.html',
  message: 'There is no such column.',
};
const work = { worksOn: vi.fn(), unfinished: vi.fn() };
const store = {
  getResource: async (subject: string) => ({ subject, title: 'Bakery' }),
} as unknown as Store;
const tools = websiteTools(store, 'did:ad:drive', work as unknown as ChatWork);
const run = (name: keyof typeof tools, input: object) =>
  (
    tools[name].execute as unknown as (
      input: object,
      options: object,
    ) => Promise<Record<string, unknown>>
  )(input, {});

beforeEach(async () => {
  vi.clearAllMocks();
  work.unfinished.mockResolvedValue(undefined);
  state.problems = [];
  state.wide = [];
  state.offline = false;
  await run('create_website', { name: 'Bakery' });
});

it('makes a website at once, that says it is being made', async () => {
  expect(config().title).toBe('Bakery');
  expect(config().files).toEqual({});
  expect(config().buildingSince).toBeGreaterThan(0);
  expect(work.worksOn).toHaveBeenCalledWith(SITE, 'did:ad:drive', 'website');
});

it('counts what is saved on this device as saved', async () => {
  state.offline = true;
  const made = await run('create_website', { name: 'Bakery' });

  expect(made.error).toBeUndefined();
  expect(made.website).toBeTruthy();
  expect(work.worksOn).toHaveBeenLastCalledWith(
    SITE,
    'did:ad:drive',
    'website',
  );
  expect(
    await run('update_website', {
      website: SITE,
      files: { 'index.html': '<p>One</p>' },
    }),
  ).toMatchObject({ status: 'ok' });
  expect(config().files).toEqual({ 'index.html': '<p>One</p>' });
  expect(config().buildingSince).toBeUndefined();
});

it('does not make the same website twice', async () => {
  work.unfinished.mockResolvedValue(SITE);
  const answer = await run('create_website', { name: 'Bakery' });

  expect(answer.error).toContain('already made');
});

it('tells the assistant what it may write', () => {
  expect(tools.create_website.description).toContain('data-each');
  // Once is enough: it is long, and the assistant always has both.
  expect(tools.update_website.description).toContain('create_website');
});

it('writes files and edits, and finishes when nothing is wrong', async () => {
  state.wide = [{ level: 'warning', file: 'index.html', message: 'Too wide.' }];
  const answer = await run('update_website', {
    website: SITE,
    files: {
      'index.html': '<h1>One</h1><p>Two</p>',
      'about/index.html': '<h1>About</h1>',
      'style.css': null,
    },
    edits: [{ file: 'index.html', old: 'Two', new: 'Three' }],
    name: 'Baker',
  });

  expect(answer).toMatchObject({
    status: 'ok',
    warnings: ['index.html: Too wide.'],
  });
  expect(config()).toEqual({
    version: 2,
    title: 'Baker',
    files: {
      'index.html': '<h1>One</h1><p>Three</p>',
      'about/index.html': '<h1>About</h1>',
    },
    buildingSince: undefined,
  });
});

it('saves a broken website, says so, and leaves it unfinished', async () => {
  state.problems = [broken];
  const answer = await run('update_website', {
    website: SITE,
    files: { 'index.html': '<p data-field="Prijs"></p>' },
  });

  expect(answer).toMatchObject({
    status: 'broken',
    errors: ['index.html: There is no such column.'],
    next: expect.stringContaining('BROKEN'),
  });
  expect(config().files['index.html']).toContain('Prijs');
  expect(config().buildingSince).toBeGreaterThan(0);
});

it('writes nothing when an edit does not fit or a file is not allowed', async () => {
  await run('update_website', {
    website: SITE,
    files: { 'index.html': '<p>One</p>' },
  });
  const before = config();

  for (const [update, message] of [
    [
      { edits: [{ file: 'index.html', old: 'not there', new: 'x' }] },
      'index.html: ',
    ],
    [{ edits: [{ file: 'a.css', old: 'a', new: 'x' }] }, 'The files are: '],
    [{ files: { 'app.js': '' } }, 'not a file a website can have'],
  ] as const)
    expect(
      (await run('update_website', { website: SITE, ...update })).error,
    ).toContain(message);

  expect(config()).toBe(before);
});

it('describes the files, or gives one', async () => {
  await run('update_website', {
    website: SITE,
    files: { 'index.html': '<p>One</p>', 'style.css': 'p { color: red }' },
  });
  state.problems = [broken];
  expect(await run('describe_website', { website: SITE })).toMatchObject({
    name: 'Bakery',
    files: {
      'index.html': expect.any(Number),
      'style.css': expect.any(Number),
    },
    status: 'broken',
  });
  expect(
    await run('describe_website', { website: SITE, file: 'style.css' }),
  ).toMatchObject({ content: 'p { color: red }' });
});
