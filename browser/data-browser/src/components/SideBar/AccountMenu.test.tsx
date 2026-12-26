// @vitest-environment jsdom
// @wc-ignore-file
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Store } from '@tomic/lib';
import { ThemeProvider } from 'styled-components';
import { buildTheme } from '../../styling';
import { startDriveTransfer } from '../../helpers/driveTransfers';
import { rememberOriginWithoutNode } from '../../helpers/originNode';
import { paths } from '../../routes/paths';
import { AccountMenu } from './AccountMenu';

const APP = 'https://app.example.com';
const store = new Store({ serverUrl: APP, connect: false });
const navigate = vi.fn();
const agent = { subject: 'me' };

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
  useNavigateWithTransition: () => navigate,
}));
vi.mock('../../hooks/usePrivateDrive', () => ({ usePrivateDrive: () => ({}) }));
vi.mock('../../hooks/useHasManagedAccount', () => ({
  useHasManagedAccount: () => true,
}));
vi.mock('../../hooks/useIsLinkedToAccount', () => ({
  useIsLinkedToAccount: () => true,
}));
vi.mock('../../hooks/useKeptAccounts', () => ({
  useKeptAccounts: () => ({ accounts: [] }),
}));
vi.mock('./useAccountAddress', () => ({ useAccountAddress: () => undefined }));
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
  expect(button.title).toBe('Sync: No server connected');

  let finish!: () => void;
  act(() => {
    finish = startDriveTransfer('me', 'atomic:one');
  });
  expect(button.title).toBe('Syncing…');
  expect(screen.getAllByTestId('sync-spinner')).toHaveLength(1);

  // What one person fetches is not the next one's.
  agent.subject = 'someone else';
  view.rerender(menu());
  expect(button.title).toBe('Sync: No server connected');
  agent.subject = 'me';
  view.rerender(menu());

  fireEvent.click(button);
  expect(navigate).toHaveBeenCalledWith(paths.sync);
  act(finish);
  expect(button.title).toBe('Sync: No server connected');
});
