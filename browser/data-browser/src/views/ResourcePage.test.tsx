// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { core, dataBrowser, server } from '@tomic/react';
import { useAppClass } from '@chunks/PluginRuns/useDriveClass';
import { useWebsiteClass } from '@chunks/Website/useWebsiteClass';
import ResourcePage from './ResourcePage';
import { LazyTablePage } from './LazyTablePage';

const state = vi.hoisted(() => ({
  classes: [] as string[],
  importProperty: '',
}));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResource: () => ({ subject: 'atomic:example', hasClasses: () => false }),
  useArray: () => [state.classes],
  useString: (_resource: unknown, property: string) => [
    property === state.importProperty ? 'source-row' : undefined,
  ],
  useValue: (_resource: unknown, property: string) => [
    property === state.importProperty ? { members: {} } : undefined,
  ],
  useStore: () => ({ getDrive: () => 'atomic:drive' }),
}));
vi.mock('@chunks/Website/useWebsiteClass', () => ({
  useWebsiteClass: vi.fn(),
}));
vi.mock('@chunks/PluginRuns/useDriveClass', () => ({ useAppClass: vi.fn() }));
vi.mock('@chunks/PluginRuns/PluginSection', () => ({
  useIsPlugin: () => false,
}));
vi.mock('@components/CustomViewProvider', () => ({
  useCustomViews: () => ({
    loading: false,
    getPluginForClass: () => undefined,
  }),
}));
vi.mock('../components/Main', () => ({
  Main: ({ children }: PropsWithChildren) => children,
}));
vi.mock('../components/Spinner', () => ({ Spinner: () => null }));
vi.mock('../components/ForkBar', () => ({ ForkBar: () => null }));
vi.mock('../components/PendingForks', () => ({ PendingForks: () => null }));
vi.mock('@chunks/PluginRuns/ImportResolutionNotice', () => ({
  ImportResolutionNotice: () => <p>Import notice</p>,
}));
vi.mock('@tomic/table-page/TablePage/index', () => ({
  TablePage: () => <h1>Test table</h1>,
}));
vi.mock('./Drive/DrivePage', () => ({ default: () => <h1>Drive</h1> }));
vi.mock('./ResourcePageDefault', () => ({
  defaultHiddenProps: [],
  ResourcePageDefault: () => <h1>Default view</h1>,
}));

afterEach(() => {
  state.importProperty = '';
  cleanup();
  vi.clearAllMocks();
});

it('renders a built-in drive without suspending for optional views or reading custom schemas', () => {
  state.classes = [server.classes.drive];
  render(<ResourcePage subject='atomic:example' />);

  expect(screen.getByRole('heading', { name: 'Drive' })).toBeDefined();
  expect(screen.queryByText('Import notice')).toBeNull();
  expect(useAppClass).not.toHaveBeenCalled();
  expect(useWebsiteClass).not.toHaveBeenCalled();
});

it.each([core.properties.localId, core.properties.importResolution])(
  'keeps the page visible while loading the notice for %s',
  async property => {
    state.classes = [server.classes.drive];
    state.importProperty = property;
    render(<ResourcePage subject='atomic:example' />);
    expect(screen.getByRole('heading', { name: 'Drive' })).toBeDefined();
    expect(await screen.findByText('Import notice')).toBeDefined();
  },
);

it('resolves drive-specific views for an unrecognised class', () => {
  state.classes = ['atomic:custom'];
  render(<ResourcePage subject='atomic:example' />);

  expect(screen.getByRole('heading', { name: 'Default view' })).toBeDefined();
  expect(useAppClass).toHaveBeenCalledWith('atomic:drive');
  expect(useWebsiteClass).toHaveBeenCalledWith('atomic:custom');
});

it('renders a preloaded table on the first frame after creation', async () => {
  state.classes = [dataBrowser.classes.table];
  await LazyTablePage.preload?.();
  render(<ResourcePage subject='atomic:table' />);
  expect(screen.getByRole('heading', { name: 'Test table' })).toBeTruthy();
});
