// @vitest-environment jsdom
// @wc-ignore-file
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '@tomic/lib';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { startDriveTransfer } from '../../helpers/driveTransfers';
import { rememberOriginWithoutNode } from '../../helpers/originNode';
import { paths } from '../../routes/paths';
import type { AccountState } from '../../hooks/useAccountState';
import { AccountMenu } from './AccountMenu';

const APP = 'https://app.example.com';
const store = new Store({ serverUrl: APP, connect: false });
const agent = { subject: 'me' };
let account: AccountState = { status: 'none', linked: false, adopted: false };

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
  useCurrentAgent: () => [agent],
  useResource: () => ({}),
  useResourceSnapshot: () => ({ resource: {}, loading: false }),
  useString: () => [undefined],
  useCanWrite: () => false,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({ drive: 'atomic:home', agent }),
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('../../hooks/usePrivateDrive', () => ({ usePrivateDrive: () => ({}) }));
vi.mock('../../hooks/useAccountState', () => ({
  useAccountState: () => account,
}));
vi.mock('../../hooks/useKeptAccounts', () => ({
  useKeptAccounts: () => ({ accounts: [] }),
}));
vi.mock('@tanstack/react-router', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  Link: ({
    to,
    hash: _hash,
    children,
    ...props
  }: { to: string; hash?: string } & React.ComponentProps<'a'>) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('./FeedbackButton', () => ({
  useFeedbackDialog: () => ({ open: vi.fn() }),
}));
vi.mock('../ResourceGlyph', () => ({ ResourceGlyph: () => null }));
vi.mock('@tomic/resource-ui/components/Dropdown/index', () => ({
  DIVIDER: 'divider',
  DropdownMenu: () => null,
}));

afterEach(() => {
  cleanup();
  agent.subject = 'me';
  account = { status: 'none', linked: false, adopted: false };
  rememberOriginWithoutNode(undefined);
});

const menu = () => (
  <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
    <AccountMenu hiddenPanels={[]} unread={0} onItemClick={vi.fn()} />
  </ThemeProvider>
);

it('spins while a drive is restored, also where the app has no server', () => {
  rememberOriginWithoutNode(APP);
  const view = render(menu());
  const button = screen.getByTestId('sidebar-sync-button');
  expect(button.title).toBe('Sync: No other device connected');

  let finish!: () => void;
  act(() => {
    finish = startDriveTransfer('me', 'atomic:one');
  });
  expect(button.title).toBe('Syncing…');
  expect(screen.getAllByTestId('sync-spinner')).toHaveLength(1);

  // What one person fetches is not the next one's.
  agent.subject = 'someone else';
  view.rerender(menu());
  expect(button.title).toBe('Sync: No other device connected');
  agent.subject = 'me';
  view.rerender(menu());

  expect(button.getAttribute('href')).toBe(paths.sync);
  act(finish);
  expect(button.title).toBe('Sync: No other device connected');
});

it('says so when the account of this identity needs signing in again', () => {
  const row = () => screen.getByTestId('account-menu-trigger');
  account = {
    status: 'needs-sign-in',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
  };
  const view = render(menu());
  expect(row().textContent).toBe('ann@example.comSign in again');

  account = {
    status: 'signed-in',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
    account: { email: 'ann@example.com' },
  };
  view.rerender(menu());
  expect(row().textContent).toBe('ann@example.com');

  // No answer is not an answer: nothing about being signed out.
  account = {
    status: 'unreachable',
    linked: true,
    adopted: true,
    address: 'ann@example.com',
  };
  view.rerender(menu());
  expect(row().textContent).toBe('ann@example.com');
  expect(row().title).toContain('could not be reached');

  account = { status: 'none', linked: false, adopted: false };
  view.rerender(menu());
  expect(row().textContent).toBe('Guest');
});
