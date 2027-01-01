// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import type { JSX } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setActionsHost } from '../embed/hostActions';
import { buildTheme, ThemeProvider } from '../../../resource-ui/test/providers';

const SERVER = 'https://a.example';

const { places, store } = vi.hoisted(() => ({
  places: vi.fn(),
  store: {
    noServer: false,
    createDrive: vi.fn(),
    notifyResourceManuallyCreated: vi.fn(),
    getClientDb: () => undefined,
    privateDriveSubject: async () => 'atomic:home',
    getResource: async () => ({ get: () => undefined, getSubjects: () => [] }),
    getServerUrl: () => 'https://a.example',
  },
}));

vi.mock('@tomic/react', async original => ({
  ...(await original<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('./RootRoutes', () => ({ appRoute: {} }));
vi.mock('../helpers/AppSettings', () => ({
  useSettings: () => ({ agent: {}, setDrive: vi.fn() }),
}));
vi.mock('../chunks/Templates/prepareTemplateDrive', () => ({
  prepareTemplateDrive: async () => undefined,
}));
vi.mock('../components/NewDrivePlaceField', () => ({
  NewDrivePlaceField: () => null,
  useNewDrivePlaces: places,
}));

import { NewDriveRoute } from './NewDriveRoute';

/** Opens the page from another one, as the app does. */
function open() {
  const root = createRootRoute();
  const page = (path: string, component = (): JSX.Element => <p>{path}</p>) =>
    createRoute({ getParentRoute: () => root, path, component });
  const history = createMemoryHistory({
    initialEntries: ['/before', '/app/new-drive'],
  });
  const router = createRouter({
    routeTree: root.addChildren([
      page('/before'),
      page('/app/show'),
      page('/app/settings'),
      page(
        '/app/new-drive',
        NewDriveRoute.options.component as () => JSX.Element,
      ),
    ]),
    history,
  });
  render(
    <ThemeProvider theme={buildTheme(false, '#0b60d0')}>
      <RouterProvider router={router} />
    </ThemeProvider>,
  );

  return history;
}

beforeEach(() => {
  store.noServer = false;
  store.createDrive.mockResolvedValue({ subject: 'atomic:new' });
  places.mockReturnValue({ places: ['device'], initial: 'device' });
});

afterEach(() => {
  cleanup();
  setActionsHost(undefined);
  vi.clearAllMocks();
});

const button = (name: string) => screen.findByRole('button', { name });

it('makes one drive, also after going back', async () => {
  const history = open();
  await screen.findByText('/app/show');
  act(() => history.back());

  await screen.findByText('/before');
  expect(history.canGoBack()).toBe(false);
  expect(store.createDrive).toHaveBeenCalledOnce();
});

it('puts the Sync page of a Cloud Server drive in its place too', async () => {
  places.mockReturnValue({ places: ['device', 'cloud'], initial: 'cloud' });
  const history = open();
  fireEvent.click(await button('Create'));
  await screen.findByText('/app/settings');
  act(() => history.back());

  await screen.findByText('/before');
});

it('puts a drive that stayed on this device in its place too', async () => {
  store.noServer = true;
  places.mockReturnValue({ places: ['device', SERVER], initial: SERVER });
  setActionsHost({ call: vi.fn().mockRejectedValue(new Error('Not allowed')) });
  const history = open();
  fireEvent.click(await button('Create'));
  fireEvent.click(await button('Open drive'));
  await screen.findByText('/app/show');
  act(() => history.back());

  await screen.findByText('/before');
  expect(store.createDrive).toHaveBeenCalledOnce();
});

it('keeps the page someone went back to while the drive was made', async () => {
  let made = (_drive: { subject: string }) => {};
  store.createDrive.mockReturnValue(new Promise(resolve => (made = resolve)));
  const history = open();
  await waitFor(() => expect(store.createDrive).toHaveBeenCalled());
  act(() => history.back());
  await screen.findByText('/before');

  await act(async () => made({ subject: 'atomic:new' }));
  await screen.findByText('/app/show');
  act(() => history.back());

  await screen.findByText('/before');
  expect(store.createDrive).toHaveBeenCalledOnce();
});
