// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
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

vi.mock('./runScript', () => ({ setPluginSchedule: vi.fn() }));
vi.mock('./pluginRequest', () => ({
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

it('turns a schedule on again at the same interval', async () => {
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
  expect(setPluginSchedule).toHaveBeenCalledWith(store, target, 900);
});

it('turns a trigger on again with the same conditions', async () => {
  const filters = [{ property: 'https://example.com/p', value: 'x' }];
  const trigger = {
    ...refused,
    queuedEvents: 1,
    query: { filters },
    onEnter: true,
    onLeave: false,
  };
  vi.stubGlobal('fetch', async () => Response.json(trigger));
  vi.mocked(fetchPlugin).mockResolvedValue(
    Response.json({ ...trigger, lastError: null, codeChanged: false }),
  );
  show(<PluginTrigger {...target} onReview={() => undefined} />);
  const alert = await screen.findByRole('alert');
  fireEvent.click(alert.querySelector('button')!);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(fetchPlugin).toHaveBeenCalledWith(
    expect.anything(),
    'https://node.test/plugin-trigger',
    {
      method: 'POST',
      body: JSON.stringify({
        ...target,
        filters,
        onEnter: true,
        onLeave: false,
        autoApply: false,
      }),
    },
  );
});
