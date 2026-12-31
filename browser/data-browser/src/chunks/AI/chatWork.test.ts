// @wc-ignore-file
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Store } from '@tomic/react';
import { ChatWork, type FollowHost } from './chatWork';

/** `building-since` per app, and per website. */
const since = new Map<string, number>();
const sites = new Map<string, number>();

vi.mock('@tomic/lib', () => ({
  appBuildingSince: async (_s: unknown, _d: string, app: string) =>
    since.get(app),
  setAppBuilding: async (_s: unknown, _d: string, app: string, at?: number) => {
    if (!since.has(app)) return false;
    if (at === undefined) since.delete(app);
    else since.set(app, at);

    return true;
  },
}));

vi.mock('@chunks/Website/websiteModel', () => ({
  websiteBuildingSince: async (_s: unknown, _d: string, site: string) =>
    sites.get(site),
  setWebsiteBuilding: async (
    _s: unknown,
    _d: string,
    site: string,
    at?: number,
  ) => {
    if (sites.has(site) && at !== undefined) sites.set(site, at);
  },
}));

const DRIVE = 'did:ad:drive';
const opened: string[] = [];
let shown: string;
let following: boolean;
let listeners: Set<() => void>;
let host: FollowHost;

const personGoesTo = (subject: string) => {
  shown = subject;
  listeners.forEach(callback => callback());
};

beforeEach(() => {
  since.clear();
  sites.clear();
  opened.length = 0;
  shown = 'home';
  following = true;
  listeners = new Set();
  host = {
    enabled: () => following,
    isOpen: subject => shown === subject,
    go: async subject => {
      opened.push(subject);
      personGoesTo(subject);
    },
    onMove: callback => {
      listeners.add(callback);

      return () => listeners.delete(callback);
    },
  };
});

afterEach(() => vi.useRealTimers());

const chat = () => new ChatWork({} as Store, host);

const makeApp = (work: ChatWork, app: string) => {
  since.set(app, Date.now());

  return work.making(Promise.resolve({ app }), DRIVE);
};

it('takes the person to what the assistant makes, once', async () => {
  const work = chat();
  work.begin(DRIVE);
  await makeApp(work, 'app');
  work.worksOn('app', DRIVE);
  work.open('doc');

  expect(opened).toEqual(['app', 'doc']);
});

it('stops following when the person goes elsewhere, until their next message', async () => {
  const work = chat();
  work.begin(DRIVE);
  personGoesTo('notes');
  work.open('app');
  expect(opened).toEqual([]);

  work.begin(DRIVE);
  work.open('app');
  expect(opened).toEqual(['app']);
});

it('does not take its own navigation for the person leaving', async () => {
  const work = chat();
  work.begin(DRIVE);
  await work.navigate(async () => personGoesTo('settings'));
  work.open('app');

  expect(opened).toEqual(['app']);
});

it('stays put when following is off, or without a message', () => {
  const work = chat();
  work.open('app');
  following = false;
  work.begin(DRIVE);
  work.open('app');

  expect(opened).toEqual([]);
});

it('puts new tables under the app of this message, or one not finished', async () => {
  const work = chat();
  work.begin(DRIVE);
  expect(await work.appForNewTable()).toBeUndefined();

  // Asked in the same breath as the app.
  const app = makeApp(work, 'app');
  expect(await work.appForNewTable()).toBe('app');
  await app;

  work.begin(DRIVE);
  expect(await work.appForNewTable()).toBe('app');
  since.delete('app');
  expect(await work.appForNewTable()).toBeUndefined();

  // Another chat knows nothing of it.
  expect(await chat().appForNewTable()).toBeUndefined();
});

it('marks an unfinished app as stopped when the reply ends, and picks it up again', async () => {
  const work = chat();
  work.begin(DRIVE);
  await makeApp(work, 'app');
  work.end();
  await vi.waitFor(() => expect(since.get('app')).toBe(0));

  // Another chat is asked to finish it.
  const other = chat();
  other.begin(DRIVE, ['app']);
  await vi.waitFor(() => expect(since.get('app')).toBeGreaterThan(0));

  // Finished is finished: no reply ending later makes it unfinished.
  since.delete('app');
  other.end();
  await new Promise(resolve => setTimeout(resolve));
  expect(since.has('app')).toBe(false);
});

it('keeps saying that it works on the app while a slow model writes', async () => {
  vi.useFakeTimers();
  const work = chat();
  work.begin(DRIVE);
  await makeApp(work, 'app');
  const start = since.get('app')!;
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(since.get('app')).toBeGreaterThan(start + 5 * 60_000);
  work.end();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(since.get('app')).toBe(0);
});

it('follows a website and keeps its mark in the same way', async () => {
  const work = chat();
  work.begin(DRIVE);
  sites.set('site', 1);
  work.worksOn('site', DRIVE, 'website');

  expect(opened).toEqual(['site']);
  expect(await work.unfinished('website')).toBe('site');
  // A table made meanwhile does not go under it, as it would with an app.
  expect(await work.appForNewTable()).toBeUndefined();

  work.end();
  await vi.waitFor(() => expect(sites.get('site')).toBe(0));

  const other = chat();
  other.begin(DRIVE, ['site']);
  await vi.waitFor(() => expect(sites.get('site')).toBeGreaterThan(0));
  other.end();
});
