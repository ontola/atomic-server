// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import {
  Agent,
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
import { AppFrame } from './AppFrame';

const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';
const GENESIS = 'https://atomicdata.dev/properties/genesis';
const LAST_COMMIT = 'https://atomicdata.dev/properties/lastCommit';
const PUBLIC_AGENT = 'https://atomicdata.dev/agents/publicAgent';

const bridges = vi.hoisted(() => {
  // jsdom brings its own Uint8Array, which the signing library does not take
  // for the one that Buffer extends.
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype)
    .constructor as typeof Uint8Array;

  return {
    started: 0,
    sourceRead: false,
    source: '',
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
  appSourceOf: async () => {
    bridges.sourceRead = true;

    return bridges.source;
  },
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

const makeApp = (by: Person, drive: string, more = {}, bornIn = drive) =>
  made(
    by,
    {
      [core.properties.name]: 'Notes',
      [core.properties.parent]: drive,
      'urn:entrypoint': 'urn:script',
      ...more,
    },
    { parent: bornIn, drive: bornIn },
  );

let store: Store;
let me: Person;
let other: Person;
const fetched: string[] = [];

beforeEach(async () => {
  bridges.started = 0;
  bridges.sourceRead = false;
  bridges.source = 'export function view() {}';
  fetched.length = 0;
  localStorage.clear();
  store = new Store({ serverUrl: 'http://localhost:9883' });
  me = await person();
  other = await person();
  store.setAgent(me.agent);
  vi.stubGlobal('fetch', async (url: RequestInfo | URL) => {
    fetched.push(new URL(String(url)).pathname);

    return new Response(JSON.stringify({ token: 'token' }));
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
  withoutData?: boolean;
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
const frame = () => document.querySelector('iframe');

async function press() {
  fireEvent.click(button()!);
  await settle();
}

function expectAsks() {
  expect(button()).toBeDefined();
  expect(frame()).toBeNull();
  expect(fetched).toEqual([]);
  expect(bridges.sourceRead).toBe(false);
  expect(bridges.started).toBe(0);
}

function expectRuns() {
  expect(button()).toBeUndefined();
  // From the source on this device, not downloaded from the server again.
  expect(frame()?.getAttribute('src')).toBeTruthy();
  expect(frame()?.getAttribute('src')).not.toContain('/plugin-ui');
  expect(bridges.sourceRead).toBe(true);
  expect(fetched).not.toContain('/plugin-view-token');
  expect(bridges.started).toBeGreaterThan(0);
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

it('does not ask for a run without data', async () => {
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject, withoutData: true });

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
  const bare = hydrated('atomic:bare', {
    [core.properties.parent]: mine.subject,
  });
  const borrowed = hydrated('atomic:borrowed', {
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

  for (const agent of [third.agent, undefined]) {
    act(() => store.setAgent(agent));
    expect(frame()).toBeNull();
    await settle();
    expect(button()).toBeDefined();
    expect(frame()).toBeNull();
  }

  act(() => store.setAgent(me.agent));
  await settle();
  expect(frame()).not.toBeNull();
});

it('asks a signed-out visitor, and keeps that answer apart', async () => {
  store.setAgent(undefined);
  const drive = await makeDrive(other);
  const app = await makeApp(other, drive.subject);
  await show({ app: app.subject, drive: drive.subject });
  expectAsks();
  await press();
  expect(button()).toBeUndefined();

  act(() => store.setAgent(me.agent));
  await settle();
  expect(button()).toBeDefined();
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
  const mine = await makeDrive(me);
  const app = await makeApp(me, mine.subject);
  vi.mocked(store.getResource).mockImplementation(() => new Promise(() => {}));
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <AppFrame app={app.subject} drive={mine.subject} />
      </ThemeProvider>
    </StoreContext.Provider>,
  );
  await act(async () => vi.advanceTimersByTimeAsync(5_000));
  expect(button()).toBeUndefined();
  expect(frame()).toBeNull();

  await act(async () => vi.advanceTimersByTimeAsync(6_000));
  expectAsks();
});

it('offers a refresh when the source changed on another device', async () => {
  const drive = await makeDrive(me);
  const app = await makeApp(me, drive.subject);
  await show({ app: app.subject, drive: drive.subject });

  const refresh = () =>
    [...document.querySelectorAll('button')].find(
      b => b.textContent === 'Refresh',
    );

  // What the frame is given once it says it is ready.
  const runs = () => {
    const post = vi
      .spyOn(frame()!.contentWindow!, 'postMessage')
      .mockImplementation(() => undefined);
    bridges.ready!();

    return (post.mock.calls[0][0] as { source: string }).source;
  };

  let commits = 0;

  const arrive = async () => {
    hydrated('urn:script', {
      [core.properties.name]: 'Script',
      [LAST_COMMIT]: `urn:commit-${++commits}`,
    });
    await settle();
  };

  const first = frame();
  const old = bridges.source;
  expect(runs()).toBe(old);

  // The entry point changed, its code did not.
  await arrive();
  expect(refresh()).toBeUndefined();

  // What runs now stays until the person says so.
  bridges.source = 'export function view() { /* new */ }';
  await arrive();
  expect(refresh()).toBeDefined();
  expect(frame()).toBe(first);
  expect(runs()).toBe(old);

  fireEvent.click(refresh()!);
  await settle();
  expect(refresh()).toBeUndefined();
  expect(frame()).not.toBe(first);
  expect(runs()).toBe(bridges.source);
});
