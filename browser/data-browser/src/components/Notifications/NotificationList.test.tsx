// @vitest-environment jsdom
// @wc-ignore-file
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThemeProvider } from 'styled-components';
import {
  core,
  dataBrowser,
  notifications,
  Store,
  StoreContext,
} from '@tomic/react';
import { buildTheme } from '../../styling';

vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ showSidebarIcons: true }),
}));
const openShared = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./useOpenNotification', () => ({
  useOpenNotification:
    () =>
    (_target: string, { onOpen }: { onOpen: () => void }) =>
      onOpen(),
}));
vi.mock('../../helpers/inviteHostDrive', () => ({ openShared }));
vi.mock('../Presence/AgentAvatar', () => ({ AgentAvatar: () => null }));

const { NotificationRows } = await import('./NotificationList');

const ADA = 'atomic:agent:QmfpRIBnx7Zk0VqYt5oWc3uJd8sLhEa1GiNb2M4aaaa';
const PLAN = `atomic:${'aB3_'.repeat(21)}xx`;

beforeEach(() => vi.stubGlobal('WebSocket', undefined));

afterEach(() => {
  cleanup();
  openShared.mockClear();
  vi.unstubAllGlobals();
});

async function renderRow(
  targetLoaded: boolean,
  onPanelOpen?: () => void,
  more: Record<string, string | number> = {},
) {
  const store = new Store({
    serverUrl: 'http://localhost:9883',
    connect: false,
  });
  store.injectFetch(async () => new Response(null, { status: 404 }));

  if (targetLoaded) {
    // In the store, without a name.
    store.getResourceLoading(PLAN, { newResource: true });
  }

  const item = store.getResourceLoading('atomic:notification', {
    newResource: true,
  });
  const values = {
    [core.properties.name]: `${ADA} assigned you something in ${PLAN}`,
    [core.properties.description]: `${ADA}: hello`,
    [dataBrowser.properties.about]: PLAN,
    [notifications.properties.notificationKind]: 'assigned',
    [notifications.properties.actor]: ADA,
    ...more,
  };

  for (const [prop, value] of Object.entries(values)) {
    await item.set(prop, value, false);
  }

  render(
    <StoreContext.Provider value={store}>
      <ThemeProvider theme={buildTheme(false, '#4C6FA5')}>
        <NotificationRows
          items={[item]}
          loading={false}
          onPanelOpen={onPanelOpen}
        />
      </ThemeProvider>
    </StoreContext.Provider>,
  );

  return screen.findByRole('button');
}

it('shows a stored title without ids while the target is not loaded', async () => {
  const row = await renderRow(false, () => {});
  expect(row.title).toBe('Someone assigned you something in an item');
  expect(row.textContent).toBe(row.title);
  expect(screen.getByLabelText('Unread')).toBeTruthy();
});

it('does not title a target without a name by its id', async () => {
  const row = await renderRow(true, () => {});
  expect(row.title).toBe('Someone assigned an item to you');
});

it('shows the body on the page, also without ids', async () => {
  const row = await renderRow(false);
  expect(row.textContent).toContain('Someone: hello');
});

const shared = {
  [core.properties.name]: `${ADA} shared Household with you`,
  [core.properties.description]: 'Household',
  [notifications.properties.notificationKind]: 'access-granted',
};

it('lists what was shared when its row is opened, also one read before', async () => {
  const row = await renderRow(false, undefined, {
    ...shared,
    [notifications.properties.readAt]: 1,
  });
  expect(row.textContent).toBe('Someone shared Household with you');
  expect(openShared).not.toHaveBeenCalled();
  row.click();
  expect(openShared).toHaveBeenCalledTimes(1);
  expect(openShared).toHaveBeenCalledWith(expect.anything(), PLAN);
});

it('does not list what another notification is about', async () => {
  (await renderRow(false)).click();
  expect(openShared).not.toHaveBeenCalled();
});
