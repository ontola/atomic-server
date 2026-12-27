// @vitest-environment jsdom
// @wc-ignore-file
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../styling';
import { AppSettingsRoute } from './AppSettings';

const readiness = vi.hoisted(() => ({
  account: undefined as Promise<void> | undefined,
  drive: undefined as Promise<void> | undefined,
}));

vi.mock('@tanstack/react-router', () => ({
  createRoute: (options: object) => ({
    options,
    useSearch: () => ({ section: 'drive' }),
  }),
}));
vi.mock('./RootRoutes', () => ({ appRoute: {} }));
vi.mock('../helpers/AppSettings', () => ({ useSettings: () => ({}) }));
vi.mock('../components/SideBar/usePanelList', () => ({
  Panel: {},
  usePanelList: () => ({}),
}));
vi.mock('@components/LocaleContext', () => ({
  useLocale: () => ({ locale: 'en', setLocale: () => undefined }),
}));
vi.mock('../embed/settings', () => ({
  showSettingsHeader: () => false,
  showAppearanceOption: () => false,
  showSettingsSection: (section: string) =>
    section === 'account' || section === 'drive',
}));
vi.mock('../components/Main', () => ({
  Main: ({ children }: React.PropsWithChildren) => <main>{children}</main>,
}));
vi.mock('@components/Settings/IntegrationSettings', () => ({
  IntegrationSettings: () => null,
}));
vi.mock('@components/AI/AISettings', () => ({ default: () => null }));
vi.mock('@components/Settings/FolderBackupSettings', () => ({
  FolderBackupSettings: () => null,
}));
vi.mock('@components/Settings/VirtualDriveSettings', () => ({
  VirtualDriveSettings: () => null,
}));
vi.mock('@components/Settings/NotificationSettings', () => ({
  NotificationSettings: () => null,
}));
vi.mock('@components/Settings/SyncSettings', () => ({
  SyncSettings: () => null,
}));
vi.mock('@components/Settings/AccountSettings', () => ({
  AccountSettings: () => {
    if (readiness.account) throw readiness.account;

    return <section aria-label='Account settings'>Account ready</section>;
  },
}));
vi.mock('@components/Settings/DriveSettings', () => ({
  DriveSettings: () => {
    const [opened, setOpened] = React.useState(false);
    if (readiness.drive) throw readiness.drive;

    return (
      <section aria-label='Drive settings'>
        <button onClick={() => setOpened(true)}>Open drive</button>
        {opened && <span>Drive opened</span>}
      </section>
    );
  },
}));

beforeEach(() => {
  readiness.account = undefined;
  readiness.drive = undefined;
});
afterEach(cleanup);

function renderSettings() {
  const Settings = AppSettingsRoute.options.component!;

  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <Settings />
    </ThemeProvider>,
  );
}

it('keeps drive settings usable while the unrelated account section suspends', async () => {
  let release!: () => void;
  readiness.account = new Promise<void>(resolve => {
    release = resolve;
  });
  renderSettings();

  const open = await screen.findByRole('button', { name: 'Open drive' });
  expect(screen.queryByRole('region', { name: 'Account settings' })).toBeNull();
  fireEvent.click(open);
  expect(screen.getByText('Drive opened')).toBeTruthy();

  await act(async () => {
    readiness.account = undefined;
    release();
  });
  expect(
    await screen.findByRole('region', { name: 'Account settings' }),
  ).toBeTruthy();
});

it('keeps account settings visible while drive settings suspend', async () => {
  readiness.drive = new Promise<void>(() => {});
  renderSettings();

  expect(
    await screen.findByRole('region', { name: 'Account settings' }),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Open drive' })).toBeNull();
});
