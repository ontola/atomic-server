// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import {
  Agent,
  commits,
  core,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import {
  decodeB64,
  encodeB64,
  encodeGenesisCert,
  signGenesisCert,
  toLegacyScheme,
} from '@tomic/lib';
import { buildTheme } from '../../styling';
import { AppCheck } from './appCheck';
import { AppFrame } from './AppFrame';
import { hashAppCode, rememberSavedAppCode } from './openedApps';

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const GENESIS = 'https://atomicdata.dev/properties/genesis';
const SOURCE = 'urn:source';
const PUBLIC_AGENT = 'https://atomicdata.dev/agents/publicAgent';

const bridges = vi.hoisted(() => {
  // jsdom brings its own Uint8Array, which the signing library does not take
  // for the one that Buffer extends.
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype)
    .constructor as typeof Uint8Array;

  return {
    started: 0,
    ready: undefined as (() => void) | undefined,
  };
});

vi.mock('@helpers/extensions/FrameBridge', () => ({
  FrameBridge: class {
    public constructor(...args: unknown[]) {
      bridges.started += 1;
      bridges.ready = args[4] as () => void;
    }
    public setStyle() {}
    public close() {}
  },
}));

vi.mock('@tomic/lib', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/lib')>()),
  readSchema: async () => ({ properties: { entrypoint: 'urn:entrypoint' } }),
  appSourceOf: async (from: Store, _drive: string, script: string) =>
    (await from.getResource(script)).get(SOURCE),
}));

interface Person {
  key: string;
  agent: Agent;
}

async function person(): Promise<Person> {
  const { publicKey, privateKey } = await Agent.generateKeyPair();
  const subject = `atomic:agent:${publicKey}`;

  return {
    key: privateKey,
    agent: Agent.fromSecret(Agent.buildSecret(privateKey, subject), 'js'),
  };
}

/** A resource made by `by`, as the store has it after reading it. */
async function made(
  by: Person,
  values: Record<string, unknown>,
  born: { parent?: string; drive?: string } = {},
) {
  const cert = {
    signerPubkey: decodeB64(await by.agent.getPublicKey()),
    createdAt: 1,
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    parent: born.parent ?? '',
    drive: born.drive ?? '',
  };
  const signature = await signGenesisCert(cert, decodeB64(by.key));

  return hydrated(`atomic:${signature}`, {
    [GENESIS]: encodeB64(encodeGenesisCert(cert)),
    ...values,
  });
}

function hydrated(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  store.addResource(resource);

  return resource;
}

const makeDrive = (by: Person, more: Record<string, unknown> = {}) =>
  made(by, {
    [core.properties.isA]: [server.classes.drive],
    [core.properties.name]: 'The drive',
    ...more,
  });

/** An app of `by`, and the script that holds its code. */
async function makeApp(
  by: Person,
  drive: string,
  more: Record<string, unknown> = {},
  bornIn = drive,
) {
  const app = await made(
    by,
    {
      [core.properties.name]: 'Notes',
      [core.properties.parent]: drive,
      ...more,
    },
    { parent: bornIn, drive: bornIn },
  );
  const script = await made(
    by,
    { [core.properties.parent]: app.subject, [SOURCE]: 'first' },
    { parent: app.subject, drive: bornIn },
  );
  change(app, { 'urn:entrypoint': script.subject });

  return app;
}

/** Gives a resource new values, as an edit that came in by sync does. */
function change(resource: Resource, values: Record<string, unknown>) {
  resource.applyHydratedValues(Object.entries(values) as never);
  store.addResource(resource, { skipCommitCompare: true });
}

const scriptOf = (app: Resource) =>
  store.resources.get(app.get('urn:entrypoint') as string)!;

/** A packaged app of `by`, whose code comes from the server. */
const makePackage = (by: Person, drive: string) =>
  made(
    by,
    {
      [core.properties.isA]: [server.classes.installation],
      [core.properties.name]: 'Notes',
      [core.properties.parent]: drive,
      [SOURCE]: 'first',
    },
    { parent: drive, drive },
  );

const changeCode = (app: Resource, code: string) =>
  change(scriptOf(app), { [SOURCE]: code });

let store: Store;
let me: Person;
let other: Person;
const fetched: string[] = [];
/** Whether the server tells which code a token is for. */
let sendsHash = true;
/** What the server serves for a token, if not the code it is for. */
let serves: string | undefined;
/** The agent the server holds an app key of. */
let appAgent: string | undefined;

beforeEach(async () => {
  bridges.started = 0;
  fetched.length = 0;
  sendsHash = true;
  serves = undefined;
  appAgent = undefined;
  localStorage.clear();
  // As a web app that its own server serves.
  store = new Store({ serverUrl: window.location.origin });
  me = await person();
  other = await person();
  store.setAgent(me.agent);
  rememberSavedAppCode(store);
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url));
    fetched.push(pathname);
    if (pathname === '/plugin-ui')
      return new Response(serves ?? searchParams.get('token'));
    if (pathname === '/app-agent')
      return new Response(JSON.stringify({ agent: appAgent }));
    const { plugin } = JSON.parse(String(init?.body)) as { plugin: string };
    const code = store.resources.get(plugin)?.get(SOURCE) as string;

    return new Response(
      JSON.stringify({
        token: code,
        ...(sendsHash ? { codeHash: hashAppCode(code) } : {}),
      }),
    );
  });
  const read = store.getResource.bind(store);
  vi.spyOn(store, 'getResource').mockImplementation((async (
    subject: string,
  ) => {
    const known = store.resources.get(store.normalizeSubject(subject));

    // Nothing else exists: reading it is refused, like a private parent.
    return known ? read(subject) : refused(subject);
  }) as never);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function refused(subject: string) {
  const resource = new Resource(subject);
  resource.setError(new Error('Unauthorized'));

  return resource;
}

type Props = {
  app: string;
  drive: string;
  table?: string;
  resource?: string;
  check?: AppCheck;
};

const settle = () =>
  act(async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
  });

async function show(props: Props) {
  const page = (now: Props) => (
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <AppFrame {...now} />
      </ThemeProvider>
    </StoreContext.Provider>
  );
  const view = render(page(props));
  await settle();

  return {
    again: async (next: Props = props) => {
      view.rerender(page(next));
      await settle();
    },
  };
}

const button = () =>
  [...document.querySelectorAll('button')].find(
    b => b.textContent === 'Open app',
  );
const refresh = () =>
  [...document.querySelectorAll('button')].find(
    b => b.textContent === 'Refresh',
  );
const frame = () => document.querySelector('iframe');

async function press() {
  fireEvent.click(button()!);
  await settle();
}

function expectAsks() {
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();
  // Which code it is may be asked; nothing of the app is loaded.
  expect(
    fetched.filter(p => p !== '/plugin-view-token' && p !== '/app-agent'),
  ).toEqual([]);
  expect(bridges.started).toBe(0);
}

const asksAgain = () =>
  !!document.body.textContent?.includes('Open “Notes” again?');

function expectRuns() {
  expect(button()).toBeUndefined();
  // From the source on this device, not downloaded from the server again.
  expect(frame()?.getAttribute('src')).toBeTruthy();
  expect(frame()?.getAttribute('src')).not.toContain('/plugin-ui');
  expect(fetched).not.toContain('/plugin-view-token');
  expect(bridges.started).toBeGreaterThan(0);
}

/** The code the frame of an app that runs from this device is given. */
function runs() {
  const post = vi
    .spyOn(frame()!.contentWindow!, 'postMessage')
    .mockImplementation(() => undefined);
  post.mockClear();
  bridges.ready!();

  return (post.mock.calls[0][0] as { source: string }).source;
}

it('starts an app of my own drive at once, in either spelling', async () => {
  const drive = await makeDrive(me);
  const app = await makeApp(me, drive.subject);
  await show({ app: app.subject, drive: toLegacyScheme(drive.subject) });

  expectRuns();
});

it('starts an app that is in a folder of my own drive', async () => {
  const drive = await makeDrive(me);
  const folder = await made(
    me,
    { [core.properties.parent]: drive.subject },
    { parent: drive.subject, drive: drive.subject },
  );
  // Born with only its folder known, as when the folder was not stamped yet.
  const app = await makeApp(me, folder.subject);
  await show({ app: app.subject, drive: drive.subject });

  expectRuns();
});

it("asks before it opens an app from someone else's drive", async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });

  expectAsks();
  expect(document.body.textContent).toContain('Open “Notes”?');
  expect(document.body.textContent).toContain('“The drive”');

  await press();
  expectRuns();
});

it('asks on a table tab and on the page of a resource too', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const { again } = await show({
    app: app.subject,
    drive: drive.subject,
    table: 'atomic:table',
  });
  expectAsks();

  await again({
    app: app.subject,
    drive: drive.subject,
    resource: 'atomic:page',
  });
  expectAsks();
});

it('does not ask for a check, which has no data', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const check = new AppCheck({ app: app.subject, resources: {} }, () => {});
  await show({ app: app.subject, drive: drive.subject, check });

  expectRuns();
});

it('asks when the open drive is not mine, writable by me or by everyone', async () => {
  for (const write of [[me.agent.subject!], [PUBLIC_AGENT]]) {
    const drive = await makeDrive(other, {
      [core.properties.write]: write,
    });
    store.setDrive(drive.subject);
    const app = await makeApp(other, drive.subject);
    await show({ app: app.subject, drive: drive.subject });

    expectAsks();
    cleanup();
  }
});

it('asks when it is not certain that the app is mine', async () => {
  const mine = await makeDrive(me);
  const theirs = await makeDrive(other, {
    'https://atomicdata.dev/properties/createdBy': me.agent.subject,
  });
  store.setDrive(mine.subject);

  // Another person's app in my drive.
  const filed = await makeApp(other, mine.subject);
  // The parent can't be read; the stamp names my drive.
  const stamped = await makeApp(other, 'atomic:private', {
    [DRIVE_PROP]: mine.subject,
  });
  // The same for an app I made, so its place stays unknown.
  const unknown = await makeApp(me, 'atomic:private', {
    [DRIVE_PROP]: mine.subject,
  });
  const claimed = await makeApp(me, theirs.subject);
  // No certificate at all, or one of another resource.
  const code = { 'urn:entrypoint': claimed.get('urn:entrypoint') };
  const bare = hydrated('atomic:bare', {
    ...code,
    [core.properties.parent]: mine.subject,
  });
  const borrowed = hydrated('atomic:borrowed', {
    ...code,
    [core.properties.parent]: mine.subject,
    [GENESIS]: mine.get(GENESIS),
  });

  for (const app of [filed, stamped, unknown, claimed, bare, borrowed]) {
    await show({ app: app.subject, drive: mine.subject });
    expectAsks();
    cleanup();
  }
});

it('asks for an app I made elsewhere that was moved below my drive', async () => {
  const mine = await makeDrive(me);
  const theirs = await makeDrive(other);
  const app = await makeApp(me, mine.subject, {}, theirs.subject);
  await show({ app: app.subject, drive: mine.subject });
  expectAsks();
  cleanup();

  // Also with a folder of theirs in between.
  const between = await made(other, { [core.properties.parent]: mine.subject });
  const nested = await makeApp(me, between.subject);
  await show({ app: nested.subject, drive: mine.subject });
  expectAsks();
});

it('asks when it runs in another drive than the one it is in', async () => {
  const mine = await makeDrive(me);
  const app = await makeApp(me, mine.subject);
  await show({ app: app.subject, drive: (await makeDrive(other)).subject });

  expectAsks();
});

it('remembers the answer per app', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const second = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  await press();
  cleanup();

  await show({ ...props, app: toLegacyScheme(app.subject) });
  expect(button()).toBeUndefined();
  expect(frame()).not.toBeNull();
  cleanup();

  await show({ ...props, app: second.subject });
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();
});

it('asks again for another account, also on an open page', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  await press();
  expect(frame()).not.toBeNull();

  const third = await person();
  act(() => store.setAgent(third.agent));
  expect(frame()).toBeNull();
  await settle();
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();

  act(() => store.setAgent(undefined));
  await settle();
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();

  act(() => store.setAgent(me.agent));
  await settle();
  expect(frame()).not.toBeNull();
});

it('tells a signed-out visitor to sign in for a package of a hosted drive, then asks', async () => {
  store.setAgent(undefined);
  const drive = await makeDrive(other);
  const app = await makePackage(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  expect(document.body.textContent).toContain('Sign in to open this app.');
  expect(frame()).toBeNull();
  expect(fetched).toEqual([]);

  act(() => store.setAgent(me.agent));
  await settle();
  expectAsks();
});

it('asks a signed-out visitor, and keeps that answer apart', async () => {
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
  store.setAgent(undefined);
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  expectAsks();
  await press();
  expect(button()).toBeUndefined();
  expect(frame()).not.toBeNull();

  act(() => store.setAgent(me.agent));
  await settle();
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();
});

it('opens for this view when storage is blocked', async () => {
  const blocked = () => {
    throw new Error('blocked');
  };

  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  const { again } = await show(props);
  await press();
  expectRuns();
  await again();
  expect(frame()).not.toBeNull();
  cleanup();

  await show(props);
  expect(button()).toBeDefined();
});

it('keeps a running app when its parents change', async () => {
  const mine = await makeDrive(me);
  const app = await makeApp(me, mine.subject);
  const { again } = await show({ app: app.subject, drive: mine.subject });
  const running = frame();
  expect(running).not.toBeNull();

  await act(async () => {
    app.applyHydratedValues([
      [core.properties.parent, 'atomic:private' as never],
    ]);
    store.addResource(app, { skipCommitCompare: true });
  });
  localStorage.clear();
  await again();
  expect(frame()).toBe(running);
});

it('asks when a parent never answers', async () => {
  vi.useFakeTimers();
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
  const mine = await makeDrive(me);
  const app = await makeApp(me, mine.subject);
  const read = vi.mocked(store.getResource).getMockImplementation()!;
  vi.mocked(store.getResource).mockImplementation(((subject: string) =>
    subject === mine.subject ? new Promise(() => {}) : read(subject)) as never);
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <AppFrame app={app.subject} drive={mine.subject} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(button()).toBeUndefined();
  expect(frame()).toBeNull();

  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expectAsks();
});

it('starts code I agreed to, and asks again when it changed', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  expect(asksAgain()).toBe(false);
  await press();
  const running = frame();

  // A running app keeps running; the next open asks.
  await act(async () => changeCode(app, 'second'));
  await settle();
  expect(frame()).toBe(running);
  cleanup();
  bridges.started = 0;

  await show(props);
  expectAsks();
  expect(asksAgain()).toBe(true);
  expect(document.body.textContent).toContain(
    'The code of this app changed since you last opened it.',
  );
  await press();
  expect(runs()).toBe('second');
  cleanup();

  await show(props);
  expect(frame()).not.toBeNull();
  cleanup();
  bridges.started = 0;

  // Only the last answer counts.
  changeCode(app, 'first');
  await show(props);
  expectAsks();
});

it('asks again when the code changed between two views of one page', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  const { again } = await show(props);
  await press();
  changeCode(app, 'second');
  await again({ ...props, table: 'atomic:table' });

  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();
});

it('asks again when the code of my own app changed', async () => {
  const drive = await makeDrive(me);
  const app = await makeApp(me, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  expectRuns();
  cleanup();
  bridges.started = 0;

  changeCode(app, 'second');
  await show(props);
  expectAsks();
  expect(asksAgain()).toBe(true);
});

it('names who made the last edit, unless that is me or not known', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  await press();
  cleanup();

  hydrated(other.agent.subject!, { [core.properties.name]: 'Robin' });
  hydrated(me.agent.subject!, { [core.properties.name]: 'Sam' });
  changeCode(app, 'second');

  const texts: string[] = [];

  for (const signer of [other.agent.subject, me.agent.subject, undefined]) {
    const commit = `atomic:commit:${signer ?? 'unknown'}`;
    if (signer) hydrated(commit, { [commits.properties.signer]: signer });
    change(scriptOf(app), { [commits.properties.lastCommit]: commit });
    await show(props);
    texts.push(document.body.textContent!);
    cleanup();
  }

  expect(texts[0]).toContain('The last edit we know of is by Robin.');

  for (const text of texts.slice(1)) {
    expect(text).toContain("We can't tell who changed it.");
    expect(text).not.toContain('The last edit');
  }
});

it('asks for my own app when someone else can write it', async () => {
  for (const writer of [other.agent.subject!, PUBLIC_AGENT]) {
    const write = {
      [core.properties.write]: [me.agent.subject, writer],
    };
    const mine = await makeDrive(me);
    const shared = await makeDrive(me, write);
    const onDrive = await makeApp(me, shared.subject);
    const onApp = await makeApp(me, mine.subject, write);
    const onCode = await makeApp(me, mine.subject);
    change(scriptOf(onCode), write);

    for (const [app, drive] of [
      [onDrive, shared],
      [onApp, mine],
      [onCode, mine],
    ]) {
      await show({ app: app.subject, drive: drive.subject });
      expectAsks();
      expect(asksAgain()).toBe(false);
      cleanup();
    }
  }
});

it('asks for my own app when its code is not in my drive, or not mine', async () => {
  const mine = await makeDrive(me);
  const theirs = await makeDrive(other);
  const elsewhere = await makeApp(me, mine.subject);
  change(scriptOf(elsewhere), { [core.properties.parent]: theirs.subject });
  const replaced = await makeApp(me, mine.subject);
  const script = await made(
    other,
    { [core.properties.parent]: replaced.subject, [SOURCE]: 'theirs' },
    { parent: replaced.subject, drive: mine.subject },
  );
  change(replaced, { 'urn:entrypoint': script.subject });

  for (const app of [elsewhere, replaced]) {
    await show({ app: app.subject, drive: mine.subject });
    expectAsks();
    cleanup();
  }
});

it('starts my own app that only I and the app itself can write', async () => {
  const drive = await makeDrive(me, {
    [core.properties.write]: [me.agent.subject],
  });
  appAgent = (await person()).agent.subject;
  const app = await makeApp(me, drive.subject, {
    [core.properties.write]: [appAgent],
  });
  await show({ app: app.subject, drive: drive.subject });

  expectRuns();
});

it('asks every time when the server does not tell which code a package has', async () => {
  sendsHash = false;
  const theirs = await makeDrive(other);
  const mine = await makeDrive(me);

  for (const [app, drive] of [
    [await makePackage(other, theirs.subject), theirs],
    [await makePackage(me, mine.subject), mine],
  ]) {
    for (let time = 0; time < 2; time++) {
      await show({ app: app.subject, drive: drive.subject });
      expect(button()).toBeDefined();
      expect(asksAgain()).toBe(false);
      expect(frame()).toBeNull();
      await press();
      expect(frame()).not.toBeNull();
      cleanup();
    }
  }

  expect(localStorage.getItem('atomic.openedApps')).toBeNull();
});

it('asks the ordinary question for an answer from before the code was kept', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  localStorage.setItem(
    'atomic.openedApps',
    JSON.stringify([JSON.stringify([app.subject, me.agent.subject])]),
  );
  await show({ app: app.subject, drive: drive.subject });
  expectAsks();
  expect(asksAgain()).toBe(false);

  await press();
  expect(JSON.parse(localStorage.getItem('atomic.openedApps')!)).toEqual([
    JSON.stringify([app.subject, me.agent.subject, hashAppCode('first')]),
  ]);
});

it('gets a new token when the question stood longer than the first one lasts', async () => {
  const drive = await makeDrive(other);
  const app = await makePackage(other, drive.subject);
  const now = vi.spyOn(Date, 'now');
  await show({ app: app.subject, drive: drive.subject });
  const start = Date.now();

  now.mockReturnValue(start + 5 * 60_000);
  change(app, { [SOURCE]: 'second' });
  await press();
  // I agreed to the first code, and this is another one.
  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();

  await press();
  expect(frame()!.getAttribute('src')).toContain('token=second');
  expect(fetched.filter(p => p === '/plugin-view-token')).toHaveLength(2);
});

it('does the same in a drive no server hosts, without a token', async () => {
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
  const mine = await makeDrive(me);
  const own = await makeApp(me, mine.subject);
  await show({ app: own.subject, drive: mine.subject });
  expect(button()).toBeUndefined();
  expect(frame()).not.toBeNull();
  cleanup();

  const theirs = await makeDrive(other);
  const app = await makeApp(other, theirs.subject);
  const props = { app: app.subject, drive: theirs.subject };
  await show(props);
  expect(button()).toBeDefined();
  // What is asked about is what runs, whatever arrives meanwhile.
  changeCode(app, 'second');
  await press();
  expect(runs()).toBe('first');
  expect(refresh()).toBeDefined();
  expect(localStorage.getItem('atomic.openedApps')).toContain(
    hashAppCode('first'),
  );
  cleanup();

  await show(props);
  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();
  await press();
  cleanup();
  await show(props);
  expect(frame()).not.toBeNull();
  expect(fetched).toEqual([]);
});

it('asks about the Release of a package in a drive no server hosts', async () => {
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
  const mine = await makeDrive(me);
  const born = { parent: mine.subject, drive: mine.subject };
  const release = await made(
    me,
    {
      [core.properties.isA]: [server.classes.release],
      [core.properties.parent]: mine.subject,
      [server.properties.source]: 'first',
    },
    born,
  );
  const app = await made(
    me,
    {
      [core.properties.isA]: [server.classes.installation],
      [core.properties.parent]: mine.subject,
      [core.properties.name]: 'Notes',
      [server.properties.installationStatus]: 'active',
      [server.properties.release]: release.subject,
    },
    born,
  );
  const props = { app: app.subject, drive: mine.subject };
  await show(props);
  expect(frame()).not.toBeNull();
  cleanup();

  change(release, { [server.properties.source]: 'second' });
  await show(props);
  expect(asksAgain()).toBe(true);
  cleanup();

  localStorage.clear();
  change(release, { [core.properties.write]: [other.agent.subject] });
  await show(props);
  expect(button()).toBeDefined();
  expect(asksAgain()).toBe(false);
});

/** Saves an edit in this page, as the code editor does. */
function edit(app: Resource, code: string) {
  const previous = scriptOf(app).get(SOURCE) as string;
  changeCode(app, code);

  return store.notifyAppCodeSaved(app.subject, code, previous);
}

it('does not ask about an app I made or a version I chose in this page', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await store.notifyAppCodeSaved(app.subject, 'first');
  await show(props);
  expectRuns();
  cleanup();

  await edit(app, 'second');
  await show(props);
  expectRuns();
  cleanup();
  bridges.started = 0;

  await store.notifyAppCodeSaved(app.subject, 'third');
  changeCode(app, 'something else');
  await show(props);
  expectAsks();
  expect(asksAgain()).toBe(true);
});

it('does not ask after I edit code I agreed to, also twice in a row', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  await press();
  cleanup();

  await edit(app, 'second');
  await show(props);
  expectRuns();
  cleanup();

  await Promise.all([edit(app, 'third'), edit(app, 'fourth')]);
  await show(props);
  expectRuns();
  expect(runs()).toBe('fourth');
});

it('asks after I edit an app I never opened', async () => {
  const theirs = await makeDrive(other);
  const shared = await makeDrive(me, {
    [core.properties.write]: [other.agent.subject],
  });

  for (const [app, drive] of [
    [await makeApp(other, theirs.subject), theirs],
    [await makeApp(me, shared.subject), shared],
  ]) {
    await edit(app, 'second');
    await show({ app: app.subject, drive: drive.subject });
    expectAsks();
    expect(asksAgain()).toBe(false);
    cleanup();
  }
});

it('asks after I edit code that changed since I agreed to it', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  await press();
  cleanup();
  bridges.started = 0;

  changeCode(app, 'second');
  await edit(app, 'third');
  await edit(app, 'fourth');
  await show(props);
  expectAsks();
  expect(asksAgain()).toBe(true);
});

it('asks for my own app when the last known edit of its code is by someone else', async () => {
  appAgent = (await person()).agent.subject;
  const drive = await makeDrive(me);

  for (const [signer, asks] of [
    [other.agent.subject, true],
    [me.agent.subject, false],
    [toLegacyScheme(me.agent.subject!), false],
    [appAgent, false],
    [undefined, false],
  ] as const) {
    bridges.started = 0;
    const app = await makeApp(me, drive.subject);
    const commit = `atomic:commit:${signer ?? 'unknown'}`;
    if (signer) hydrated(commit, { [commits.properties.signer]: signer });
    change(scriptOf(app), { [commits.properties.lastCommit]: commit });
    await show({ app: app.subject, drive: drive.subject });

    if (asks) expectAsks();
    else expectRuns();

    expect(asksAgain()).toBe(false);
    cleanup();
  }
});

it('reads who made the last edit on this device in a drive no server hosts', async () => {
  vi.spyOn(store, 'isUnhostedDrive').mockReturnValue(true);
  vi.spyOn(store, 'isUnhostedSubject').mockReturnValue(true);
  const drive = await makeDrive(me);
  const commit = 'atomic:commit:last';
  const app = await makeApp(me, drive.subject);
  change(scriptOf(app), { [commits.properties.lastCommit]: commit });
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  expect(frame()).not.toBeNull();
  expect(store.getResource).not.toHaveBeenCalledWith(commit);
  cleanup();

  localStorage.clear();
  hydrated(commit, { [commits.properties.signer]: other.agent.subject });
  await show(props);
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();
});

it('offers a refresh when the code changed, which asks as a new open does', async () => {
  const drive = await makeDrive(me);
  const app = await makeApp(me, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  const first = frame();
  expect(runs()).toBe('first');

  // The entry point changed, its code did not.
  await act(async () =>
    change(scriptOf(app), { [core.properties.name]: 'View' }),
  );
  await settle();
  expect(refresh()).toBeUndefined();

  // What runs now stays until the person says so.
  await act(async () => changeCode(app, 'second'));
  await settle();
  expect(refresh()).toBeDefined();
  expect(frame()).toBe(first);
  expect(runs()).toBe('first');

  fireEvent.click(refresh()!);
  await settle();
  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();
  await press();
  expect(refresh()).toBeUndefined();
  expect(runs()).toBe('second');

  // My own edit of what I agreed to needs no answer.
  await act(async () => edit(app, 'third'));
  await settle();
  fireEvent.click(refresh()!);
  await settle();
  expect(button()).toBeUndefined();
  expect(runs()).toBe('third');
});

it('runs what I agreed to when other code arrives while it asks', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  await act(async () => changeCode(app, 'second'));
  await settle();
  await press();
  expect(runs()).toBe('first');

  fireEvent.click(refresh()!);
  await settle();
  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();
});

it('gives a package of a hosted drive the code its token is for', async () => {
  const drive = await makeDrive(other);
  const app = await makePackage(other, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  await show(props);
  expectAsks();
  await press();
  expect(frame()!.getAttribute('src')).toContain('token=first');
  cleanup();

  change(app, { [SOURCE]: 'second' });
  await show(props);
  expect(asksAgain()).toBe(true);
  expect(frame()).toBeNull();
});

describe('when the server is another origin than the page', () => {
  beforeEach(() => store.setServerUrl('http://localhost:9883'));

  it("gives the page's own frame the code of a package", async () => {
    const drive = await makeDrive(other);
    const app = await makePackage(other, drive.subject);
    await show({ app: app.subject, drive: drive.subject });
    expect(button()).toBeDefined();
    expect(frame()).toBeNull();

    await press();
    const src = new URL(frame()!.getAttribute('src')!, window.location.href);
    expect(src.origin).toBe(window.location.origin);
    expect(src.pathname).toMatch(/app-frame.*\.html$/);
    expect(frame()!.hasAttribute('srcdoc')).toBe(false);
    expect(frame()!.getAttribute('sandbox')).toBe('allow-scripts allow-modals');
    expect(runs()).toBe('first');
    expect(fetched.filter(p => p !== '/app-agent')).toEqual([
      '/plugin-view-token',
      '/plugin-ui',
    ]);
    cleanup();

    change(app, { [SOURCE]: 'second' });
    await show({ app: app.subject, drive: drive.subject });
    expect(asksAgain()).toBe(true);
  });

  it('does not run other code than its token is for', async () => {
    const drive = await makeDrive(me);
    const app = await makePackage(me, drive.subject);
    serves = 'second';
    await show({ app: app.subject, drive: drive.subject });
    expect(frame()).toBeNull();
    expect(document.body.textContent).toContain('This app was just changed');
  });

  it('runs a drive app from this device, as everywhere', async () => {
    const drive = await makeDrive(me);
    const app = await makeApp(me, drive.subject);
    await show({ app: app.subject, drive: drive.subject });
    expectRuns();
  });
});

it('keeps the code of a running app up to date when its drive is not the open one', async () => {
  const drive = await makeDrive(me);
  const app = await makeApp(me, drive.subject);
  const props = { app: app.subject, drive: drive.subject };
  const letGo = vi.fn();
  const follow = vi.spyOn(store, 'subscribeLive').mockReturnValue(letGo);
  const read = vi.spyOn(store, 'fetchResourceFromServer');

  store.setDrive(drive.subject);
  await show(props);
  expect(follow).not.toHaveBeenCalled();
  cleanup();

  store.setDrive((await makeDrive(me)).subject);
  read.mockImplementation((async () => changeCode(app, 'second')) as never);
  await show(props);
  expect(follow).toHaveBeenCalledWith(scriptOf(app).subject);
  expect(runs()).toBe('first');
  expect(refresh()).toBeDefined();
  cleanup();
  expect(letGo).toHaveBeenCalled();
});
