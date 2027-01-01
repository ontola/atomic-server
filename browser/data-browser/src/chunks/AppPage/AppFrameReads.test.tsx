// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import {
  core,
  dataBrowser,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import type { FrameSession } from '@helpers/extensions/FrameBridge';
import { DialogGlobalContextProvider } from '@tomic/ui/components/Dialog/DialogGlobalContextProvider';
import { buildTheme } from '../../styling';
import { AppFrame } from './AppFrame';
import { AppAccessDialog } from './AppAccessDialog';
import * as access from './appTableAccess';

type Handle = (message: unknown, session: FrameSession) => void;
const bridge = vi.hoisted(() => ({ handle: undefined as Handle | undefined }));

vi.mock('@helpers/extensions/FrameBridge', () => ({
  FrameBridge: class {
    public constructor(_frame: unknown, handle: Handle) {
      bridge.handle = handle;
    }
    public setStyle() {}
    public close() {}
  },
}));
vi.mock('./OpenAppGate', () => ({
  OpenAppGate: ({ children }: React.PropsWithChildren) => children,
}));
vi.mock('./appCode', () => ({
  loadAppCode: async () => ({ hash: 'h', srcDoc: '<p>app</p>' }),
}));
// A link needs a router.
vi.mock('@tomic/resource-ui/views/ResourceInline/index', () => ({
  ResourceInline: () => null,
}));
vi.mock('./useAppBuilding', () => ({ useAppBuilding: () => 'ready' }));

const { isA, name, parent, write } = core.properties;
const ME = 'atomic:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DRIVE = 'atomic:drive';
const APP = 'atomic:app';
const OTHER_DRIVE = 'atomic:otherDrive';
const NOTE = 'atomic:note';
const NOTE_2 = 'atomic:note2';

let store: Store;
const posted: Array<Record<string, unknown>> = [];
const watched = new Map<string, () => void>();
const session: FrameSession = {
  isActive: () => true,
  post: message => posted.push(message as Record<string, unknown>),
  watch: (key, subscribe) => {
    if (!watched.has(key)) watched.set(key, subscribe());
  },
  unwatch: key => {
    watched.get(key)?.();
    watched.delete(key);
  },
};

function add(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });
}

beforeEach(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };

  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}')),
  );
  // Asks the server for the agent of the app.
  vi.spyOn(access, 'tablesOfApp').mockResolvedValue([]);
  localStorage.clear();
  posted.length = 0;
  watched.clear();
  store = new Store({ serverUrl: window.location.origin });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  add(DRIVE, { [isA]: [server.classes.drive], [write]: [ME] });
  add(APP, { [parent]: DRIVE, [name]: 'Notes' });
  add(OTHER_DRIVE, { [isA]: [server.classes.drive], [name]: 'Private' });
  add(NOTE, { [parent]: OTHER_DRIVE, [name]: 'Diary' });
  add(NOTE_2, { [parent]: OTHER_DRIVE, [name]: 'Letters' });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const page = (more?: React.ReactNode) => (
  <StoreContext.Provider value={store}>
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DialogGlobalContextProvider>
        <AppFrame app={APP} drive={DRIVE} />
        {more}
      </DialogGlobalContextProvider>
    </ThemeProvider>
  </StoreContext.Provider>
);

async function open() {
  const view = render(page());
  await waitFor(() => expect(bridge.handle).toBeDefined());

  return view;
}

const request = (id: number, op: string, subject: string) =>
  act(async () => {
    bridge.handle!({ __atomic: true, id, op, subject }, session);
  });
const reply = (id: number) => posted.find(m => m.id === id && !m.type);
const text = () => document.body.textContent ?? '';

async function press(label: string) {
  const button = await waitFor(() => {
    const found = [...document.querySelectorAll('dialog[open] button')].find(
      b => b.textContent === label,
    );
    expect(found).toBeDefined();

    return found!;
  });
  await act(async () => fireEvent.click(button));
}

it('asks two questions one after the other, each about its own place', async () => {
  await open();
  await request(1, 'get', NOTE);
  await request(2, 'get', NOTE_2);

  await waitFor(() => expect(text()).toContain('wants to read “Diary”'));
  // The frame should not give up while the person decides.
  expect(posted).toContainEqual({
    type: 'atomic.view.waiting',
    version: 1,
    id: 1,
  });
  expect(reply(1)).toBeUndefined();
  await press('Allow');
  await waitFor(() =>
    expect(reply(1)).toMatchObject({ result: { title: 'Diary' } }),
  );

  await waitFor(() => expect(text()).toContain('wants to read “Letters”'));
  await press('Deny');
  await waitFor(() => expect(reply(2)).toMatchObject({ code: 'forbidden' }));
});

it('tells of changes until the person takes the permission back', async () => {
  const view = await open();
  const changes = () => posted.filter(m => m.__atomicChanged === NOTE).length;
  const change = (title: string) =>
    act(async () => add(NOTE, { [parent]: OTHER_DRIVE, [name]: title }));

  await request(1, 'subscribe', NOTE);
  expect(watched.size).toBe(0);
  await press('Allow');
  await waitFor(() => expect(reply(1)).toMatchObject({ result: true }));
  await change('Diary 2');
  await waitFor(() => expect(changes()).toBeGreaterThan(0));

  view.rerender(page(<AppAccessDialog app={APP} onClosed={() => {}} />));
  await press('Remove access');
  await waitFor(() => expect(text()).toContain('Only its own data.'));
  const before = changes();
  await change('Diary 3');
  await waitFor(() => expect(watched.size).toBe(0));
  expect(changes()).toBe(before);

  // The next request asks again, since taking it back was not a refusal.
  await request(2, 'get', NOTE);
  await waitFor(() => expect(text()).toContain('wants to read “Diary 3”'));
});

it('takes nothing away while it cannot tell which tables an app changes', async () => {
  const view = await open();
  await request(1, 'get', NOTE);
  await press('Allow');
  const tables = vi
    .spyOn(access, 'tablesOfApp')
    .mockRejectedValueOnce(new Error('No connection'))
    .mockResolvedValue([]);
  view.rerender(page(<AppAccessDialog app={APP} onClosed={() => {}} />));
  await waitFor(() =>
    expect(text()).toContain('Could not load what this app can change.'),
  );
  expect(text()).toContain('No connection');
  expect(text()).not.toContain('Remove access');

  await press('Try again');
  await waitFor(() => expect(text()).toContain('Remove access'));
  expect(text()).not.toContain('Could not load');
  expect(tables).toHaveBeenCalledTimes(2);
});

it('asks before it contacts another server, also to open a page', async () => {
  const view = await open();
  const fetched = vi.spyOn(store, 'getResource');
  const there = (path: string) => `https://api.example.com/${path}`;

  await request(1, 'openResource', there('a'));
  await waitFor(() =>
    expect(text()).toContain('Let “Notes” contact api.example.com?'),
  );
  expect(posted).toContainEqual({
    type: 'atomic.view.waiting',
    version: 1,
    id: 1,
  });
  await press('Deny');
  await waitFor(() => expect(reply(1)).toMatchObject({ code: 'forbidden' }));
  // Refused, so not asked again while the app is open.
  await request(2, 'get', there('b'));
  await waitFor(() => expect(reply(2)).toMatchObject({ code: 'forbidden' }));
  expect(fetched.mock.calls.flat()).not.toContain(there('b'));

  await request(3, 'get', 'https://other.example/c');
  await waitFor(() => expect(text()).toContain('contact other.example?'));
  expect(fetched.mock.calls.flat()).not.toContain('https://other.example/c');
  await press('Allow');
  await waitFor(() =>
    expect(fetched.mock.calls.flat()).toContain('https://other.example/c'),
  );

  // The servers are known when the tables are not, so they can be taken back.
  vi.mocked(access.tablesOfApp).mockRejectedValue(new Error('No connection'));
  view.rerender(page(<AppAccessDialog app={APP} onClosed={() => {}} />));
  await waitFor(() => expect(text()).toContain('Could not load'));
  expect(text()).toContain('You let it contact these servers:');
  await press('Remove access');
  await waitFor(() =>
    expect(text()).not.toContain('You let it contact these servers:'),
  );
});

it('asks one thing at a time: about a server, a table and a page', async () => {
  const PLANT = 'atomic:plant';
  add(PLANT, { [parent]: DRIVE, [isA]: [core.classes.class] });
  add('atomic:plants', {
    [parent]: DRIVE,
    [name]: 'Plants',
    [isA]: [dataBrowser.classes.table],
    [core.properties.classtype]: PLANT,
  });
  add('atomic:fern', { [parent]: 'atomic:plants', [isA]: [PLANT] });
  await open();
  const dialogs = () => [...document.querySelectorAll('dialog[open]')];
  const asked: string[] = [];

  await request(1, 'get', 'https://api.example.com/a');
  await request(2, 'destroy', 'atomic:fern');
  await request(3, 'get', NOTE);

  for (let i = 0; i < 3; i++) {
    await waitFor(() => expect(dialogs()).toHaveLength(1));
    // Time for a second one to come, if it did not wait.
    await act(() => new Promise(resolve => setTimeout(resolve, 100)));
    expect(dialogs()).toHaveLength(1);
    const said = dialogs()[0].textContent ?? '';
    asked.push(said);
    await press(said.includes('Deny') ? 'Deny' : 'OK');
    await waitFor(() => expect(dialogs()[0]?.textContent).not.toBe(said));
  }

  const all = asked.join('\n');
  expect(all).toContain('contact api.example.com?');
  expect(all).toContain("Notes can't change Plants");
  expect(all).toContain('wants to read “Diary”');
  await waitFor(() => expect([1, 2, 3].map(reply)).not.toContain(undefined));
});
