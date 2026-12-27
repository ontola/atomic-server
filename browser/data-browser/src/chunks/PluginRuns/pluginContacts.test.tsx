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
  describePlugin,
  executeServerPlugin,
  Resource,
  server,
  Store,
  StoreContext,
} from '@tomic/react';
import { DialogGlobalContextProvider } from '@tomic/ui/components/Dialog/DialogGlobalContextProvider';
import { AppAccessDialog } from '@chunks/AppPage/AppAccessDialog';
import * as access from '@chunks/AppPage/appTableAccess';
import { buildTheme } from '../../styling';
import { fetchPlugin } from './pluginRequest';
import { PluginContactQuestion } from './PluginContactQuestion';
import { prepareRun, setPluginSchedule } from './runScript';

vi.mock('@tomic/lib/plugin-run.worker.js?worker', () => ({
  default: class {},
}));
vi.mock('./pluginRequest', async original => ({
  ...(await original<typeof import('./pluginRequest')>()),
  fetchPlugin: vi.fn(async () => new Response()),
}));
vi.mock('@tomic/react', async original => {
  const terms = {
    properties: {
      'plugin-source': 'urn:source',
      'plugin-schemas': 'urn:schemas',
      'plugin-connection': 'urn:connection',
    },
    classes: {},
  };

  return {
    ...(await original<typeof import('@tomic/react')>()),
    describePlugin: vi.fn(),
    executeServerPlugin: vi.fn(),
    ensureSchema: async () => terms,
    findSchema: async () => terms,
    signRequest: async () => ({}),
  };
});

const { isA, name, parent } = core.properties;
const ME = 'atomic:agent:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DRIVE = 'atomic:drive';
const API = 'https://api.example.com';
const SOURCE = 'export const manifest = {}';

let store: Store;
let secrets: { origins: string[] }[];
let count = 0;

function add(subject: string, values: Record<string, unknown>) {
  const resource = new Resource(subject);
  resource.applyHydratedValues(Object.entries(values) as never);
  resource.loading = false;
  store.addResource(resource, { skipCommitCompare: true });

  return subject;
}

/** A refusal is remembered for the session, so each test has its own. */
const newPlugin = (more: Record<string, unknown> = {}) =>
  add(`atomic:plugin${++count}`, {
    [parent]: DRIVE,
    [name]: 'Orders',
    'urn:source': SOURCE,
    ...more,
  });

const declares = (...urls: string[]) =>
  vi.mocked(describePlugin).mockResolvedValue({
    schemaVersion: 2,
    secrets: [],
    operations: urls.map((url, i) => ({
      id: `op${i}`,
      method: 'GET',
      url,
      effect: 'read',
    })),
  });

const run = (plugin: string, by?: 'person' | 'assistant') =>
  prepareRun(
    store,
    SOURCE,
    { kind: 'manual', at: 1, subject: plugin },
    { plugin, drive: DRIVE },
    by,
  );

beforeEach(() => {
  // jsdom has no modal dialogs.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };

  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };

  localStorage.clear();
  // There is no server to open a socket to. A real one closes late, and its
  // log line can then come after the tests are done.
  vi.stubGlobal('WebSocket', undefined);
  vi.spyOn(console, 'warn').mockReturnValue(undefined);
  vi.spyOn(console, 'error').mockReturnValue(undefined);
  secrets = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ secrets }))),
  );
  vi.mocked(executeServerPlugin)
    .mockReset()
    .mockResolvedValue({
      verdict: '{"intents":[],"problems":[]}',
    } as never);
  vi.mocked(fetchPlugin).mockClear();
  store = new Store({ serverUrl: 'https://node.test' });
  vi.spyOn(store, 'getAgent').mockReturnValue({ subject: ME } as never);
  add(DRIVE, { [isA]: [server.classes.drive] });
  declares(`${API}/orders/{number}`);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (more?: React.ReactNode) =>
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
        <DialogGlobalContextProvider>
          <PluginContactQuestion />
          {more}
        </DialogGlobalContextProvider>
      </ThemeProvider>
    </StoreContext.Provider>,
  );
const text = () => document.body.textContent ?? '';
const asks = (host: string) =>
  waitFor(() => expect(text()).toContain(`Let “Orders” contact ${host}?`));

async function press(label: string) {
  const button = [...document.querySelectorAll('button')].find(
    b => b.textContent === label,
  );
  await act(async () => fireEvent.click(button!));
}

it('asks once for each server before a plugin runs, whoever starts it', async () => {
  show();
  const plugin = newPlugin();
  const first = run(plugin, 'assistant');
  await asks('api.example.com');
  expect(executeServerPlugin).not.toHaveBeenCalled();
  await press('Allow');
  await first;
  expect(executeServerPlugin).toHaveBeenCalledOnce();

  // The same server, also for a schedule: no question.
  await run(plugin);
  await setPluginSchedule(store, { plugin, drive: DRIVE }, 900);
  expect(executeServerPlugin).toHaveBeenCalledTimes(2);
  expect(fetchPlugin).toHaveBeenCalledOnce();

  declares(`${API}/orders`, 'https://new.example/x');
  const second = run(plugin);
  await asks('new.example');
  expect(executeServerPlugin).toHaveBeenCalledTimes(2);
  await press('Allow');
  await second;
});

it('tells the server what is allowed, also when that is nothing', async () => {
  show();
  const sent = () => vi.mocked(executeServerPlugin).mock.lastCall![1].contacts;
  const scheduled = () =>
    JSON.parse(
      (vi.mocked(fetchPlugin).mock.lastCall![2] as RequestInit).body as string,
    ).contacts;
  const plugin = newPlugin();
  const target = { plugin, drive: DRIVE };
  const started = run(plugin, 'assistant');
  await asks('api.example.com');
  await press('Allow');
  await started;
  expect(sent()).toEqual([API]);
  await setPluginSchedule(store, target, 900, undefined, 'assistant');
  expect(scheduled()).toEqual([API]);

  // On the server for its secret, which is for no server yet.
  vi.mocked(describePlugin).mockResolvedValue({ secrets: [] });
  secrets = [{ origins: [] }];
  const quiet = newPlugin();
  await run(quiet);
  expect(sent()).toEqual([]);
  await setPluginSchedule(store, { plugin: quiet, drive: DRIVE }, 900);
  expect(scheduled()).toEqual([]);
});

it('asks for the server of a stored secret too', async () => {
  show();
  vi.mocked(describePlugin).mockResolvedValue({ secrets: [] });
  secrets = [{ origins: ['https://secret.example'] }];
  const started = run(newPlugin());
  await asks('secret.example');
  await press('Allow');
  await started;
  expect(executeServerPlugin).toHaveBeenCalledOnce();
});

it('tells the assistant of a refusal, and asks again only for the person', async () => {
  show();
  const plugin = newPlugin();
  const refused = run(plugin, 'assistant').catch(e => e.message);
  await asks('api.example.com');
  await press('Deny');
  expect(await refused).toContain('not allowed this plugin to contact');

  await expect(run(plugin, 'assistant')).rejects.toThrow('Do not try again');
  await expect(
    setPluginSchedule(
      store,
      { plugin, drive: DRIVE },
      900,
      undefined,
      'assistant',
    ),
  ).rejects.toThrow('not allowed');
  expect(fetchPlugin).not.toHaveBeenCalled();
  expect(executeServerPlugin).not.toHaveBeenCalled();

  const mine = run(plugin);
  await asks('api.example.com');
  await press('Allow');
  await mine;
  await run(plugin, 'assistant');
  expect(executeServerPlugin).toHaveBeenCalledTimes(2);
});

it('can be taken back where the answers for apps are', async () => {
  const plugin = newPlugin();
  vi.spyOn(access, 'tablesOfApp').mockResolvedValue([]);
  show(<AppAccessDialog app={plugin} onClosed={() => {}} />);
  const started = run(plugin);
  await asks('api.example.com');
  await press('Allow');
  await started;
  await waitFor(() => expect(text()).toContain('contact these servers'));
  await press('Remove access');

  const again = run(plugin).catch(e => e.message);
  await asks('api.example.com');
  await press('Deny');
  expect(await again).toBe(
    'You have not allowed this app to contact api.example.com.',
  );
});

it('answers at once where no question can be shown', async () => {
  const plugin = newPlugin();
  await expect(run(plugin, 'assistant')).rejects.toThrow(
    "open the plugin's page in the web app",
  );
  await expect(
    setPluginSchedule(store, { plugin, drive: DRIVE }, 900),
  ).rejects.toThrow('api.example.com');
  expect(executeServerPlugin).not.toHaveBeenCalled();
  expect(fetchPlugin).not.toHaveBeenCalled();
});

it('has no question for what needs none', async () => {
  // Approved when it was installed.
  await run(
    newPlugin({
      [isA]: [server.classes.installation],
      [server.properties.releaseId]: 'blake3:abc',
    }),
  );
  expect(
    vi.mocked(executeServerPlugin).mock.lastCall![1].contacts,
  ).toBeUndefined();
  // Turning a schedule off.
  await setPluginSchedule(store, { plugin: newPlugin(), drive: DRIVE }, null);
  expect(executeServerPlugin).toHaveBeenCalledOnce();
  expect(fetchPlugin).toHaveBeenCalledOnce();
});
