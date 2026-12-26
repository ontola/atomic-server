// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { StoreContext, type Store } from '@tomic/react';
import { defaultUITheme } from '@tomic/ui/theme';
import { PluginSchedule } from './PluginSchedule';
import { PluginTrigger } from './PluginTrigger';
import { requestPlugin, fetchPlugin } from './pluginRequest';
import { setPluginSchedule } from './runScript';

vi.mock('./runScript', () => ({
  setPluginSchedule: vi.fn(),
  requirePluginContacts: vi.fn(async () => []),
}));
vi.mock('./pluginRequest', async original => ({
  ...(await original<typeof import('./pluginRequest')>()),
  pluginUrl: (endpoint: string) => endpoint,
  requestPlugin: vi.fn(),
  fetchPlugin: vi.fn(),
}));
vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  signRequest: async () => ({}),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const target = { drive: 'drive', plugin: 'plugin' };
const store = {
  getServerUrl: () => 'https://node.test',
  getAgent: () => ({}),
} as unknown as Store;
const refused = {
  lastError: 'The code of this plugin changed.',
  codeChanged: true,
  codeHash: 'shown',
  waitsForAction: false,
  autoApply: null,
  pendingVerdict: null,
};

const show = (panel: React.ReactNode) =>
  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={defaultUITheme as unknown as DefaultTheme}>
        {panel}
      </ThemeProvider>
    </StoreContext.Provider>,
  );

it('approves the code of a schedule at the same interval', async () => {
  const schedule = { ...refused, intervalSeconds: 900, lastRunAt: null };
  vi.mocked(requestPlugin)
    .mockResolvedValueOnce({ ok: true, body: schedule })
    .mockResolvedValue({
      ok: true,
      body: { ...schedule, lastError: null, codeChanged: false },
    });
  show(
    <PluginSchedule {...target} onReview={() => undefined} reviewedNonce={0} />,
  );
  const alert = await screen.findByRole('alert');
  expect(screen.queryByText(/The last background run failed/)).toBeNull();
  fireEvent.click(alert.querySelector('button')!);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(setPluginSchedule).toHaveBeenCalledWith(store, target, 900, 'shown');
});

it('changes the interval without approving code', async () => {
  const schedule = { ...refused, intervalSeconds: 900, lastRunAt: null };
  vi.mocked(requestPlugin).mockResolvedValue({ ok: true, body: schedule });
  show(
    <PluginSchedule {...target} onReview={() => undefined} reviewedNonce={0} />,
  );
  await screen.findByRole('alert');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: '3600' } });
  await waitFor(() =>
    expect(setPluginSchedule).toHaveBeenCalledWith(
      store,
      target,
      3600,
      undefined,
    ),
  );
});

it('shows changed code next to another error, and what to do with a waiting run', async () => {
  vi.mocked(requestPlugin).mockResolvedValue({
    ok: true,
    body: {
      ...refused,
      lastError: 'offline',
      pendingVerdict: '{}',
      waitsForAction: true,
      intervalSeconds: 900,
      lastRunAt: null,
    },
  });
  show(
    <PluginSchedule {...target} onReview={() => undefined} reviewedNonce={0} />,
  );
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Discard that run first');
  expect(screen.getByText(/run failed: offline/)).toBeTruthy();
});

const filters = [{ property: 'https://example.com/p', value: 'x' }];
const trigger = {
  ...refused,
  queuedEvents: 1,
  query: { filters },
  onEnter: true,
  onLeave: false,
};

const sent = () =>
  vi
    .mocked(fetchPlugin)
    .mock.calls.map(([, , init]) =>
      JSON.parse((init as { body: string }).body),
    );

it('approves the code of a trigger with the same conditions', async () => {
  vi.stubGlobal('fetch', async () => Response.json(trigger));
  vi.mocked(fetchPlugin).mockResolvedValue(
    Response.json({ ...trigger, lastError: null, codeChanged: false }),
  );
  show(<PluginTrigger {...target} onReview={() => undefined} />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).not.toContain('waiting for an integration action');
  fireEvent.click(alert.querySelector('button')!);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(sent()).toEqual([
    {
      ...target,
      filters,
      onEnter: true,
      onLeave: false,
      autoApply: false,
      approveCode: 'shown',
      contacts: [],
    },
  ]);
});

it('asks for review without approving code', async () => {
  const automatic = { ...trigger, autoApply: {}, codeChanged: false };
  vi.stubGlobal('fetch', async () => Response.json(automatic));
  vi.mocked(fetchPlugin).mockResolvedValue(Response.json(trigger));
  show(<PluginTrigger {...target} onReview={() => undefined} />);
  fireEvent.click(await screen.findByText('Require review'));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).not.toHaveProperty('approveCode');
});

it('sends what is allowed along with automatic writes', async () => {
  const schedule = {
    ...refused,
    codeChanged: false,
    lastError: null,
    intervalSeconds: 900,
    lastRunAt: null,
  };
  vi.mocked(requestPlugin).mockResolvedValue({ ok: true, body: schedule });
  show(
    <PluginSchedule {...target} onReview={() => undefined} reviewedNonce={0} />,
  );
  fireEvent.click(await screen.findByRole('checkbox'));
  await waitFor(() => expect(requestPlugin).toHaveBeenCalledTimes(2));
  const [, url, init] = vi.mocked(requestPlugin).mock.lastCall!;
  expect(url).toContain('/plugin-auto-apply');
  expect(JSON.parse((init as { body: string }).body)).toEqual({
    ...target,
    enabled: true,
    contacts: [],
  });
});

it('says so when the code changes again before it is approved', async () => {
  vi.useFakeTimers();
  let codeHash = 'shown';
  vi.stubGlobal('fetch', async () => Response.json({ ...trigger, codeHash }));
  vi.mocked(fetchPlugin).mockImplementation(async () =>
    Response.json({ ...trigger, codeChanged: false }),
  );
  show(<PluginTrigger {...target} onReview={() => undefined} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText('Approve current code')).toBeTruthy();

  codeHash = 'newer';
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(screen.queryByText('Approve current code')).toBeNull();
  expect(screen.getByText(/The code changed again/)).toBeTruthy();
  fireEvent.click(screen.getByText('I checked the new code'));
  expect(sent()).toEqual([]);
  fireEvent.click(screen.getByText('Approve current code'));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(sent()).toMatchObject([{ approveCode: 'newer' }]);
});
