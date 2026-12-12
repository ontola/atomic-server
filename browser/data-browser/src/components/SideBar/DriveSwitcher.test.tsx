// @vitest-environment jsdom
// @wc-ignore-file
import { afterEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { DropdownContainer } from '@tomic/ui/components/Dropdown/DropdownContainer';
import { Store } from '@tomic/lib';
import { buildTheme } from '../../styling';
import { startDriveTransfer } from '../../helpers/driveTransfers';
import { DriveSwitcher } from './DriveSwitcher';

const drive = 'atomic:one';
const store = new Store({ serverUrl: 'https://example.com', connect: false });
const select = vi.fn();
let privateDrive: string | undefined = drive;
let loading = true;
let error: Error | undefined;

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useResources: () => new Map(),
  useResourceSnapshot: () => ({ resource: {}, loading, error }),
  useArray: () => [[], vi.fn()],
  useStore: () => store,
}));
vi.mock('../../helpers/AppSettings', () => ({
  useSettings: () => ({
    drive,
    setDrive: select,
    agent: privateDrive ? { subject: 'me' } : undefined,
  }),
}));
vi.mock('../../hooks/usePrivateDrive', () => ({
  usePrivateDrive: () => ({ privateDrive, loading: false }),
}));
vi.mock('../../hooks/useAccountDriveCatalog', () => ({
  useAccountDriveCatalog: () => ({
    subjects: [],
    entries: [{ drive_subject: drive, drive_name: 'Notes' }],
    loading: false,
  }),
}));
vi.mock('../../hooks/useDriveHostingStates', () => ({
  useDriveHostingStates: () => ({
    state: () => ({ kind: 'local', label: 'Local', hint: '' }),
    refresh: vi.fn(),
  }),
}));
vi.mock('../Drives/DriveMenu', () => ({ useDriveMenu: () => ({}) }));
vi.mock('../Drives/FavoriteButton', () => ({ FavoriteButton: () => null }));
vi.mock('../../hooks/useDriveHistory', () => ({
  useDriveHistory: () => [[], vi.fn()],
}));
vi.mock('../../hooks/useDriveVisits', () => ({
  useDriveVisits: () => [{}, vi.fn()],
}));
vi.mock('../../hooks/useNavigateWithTransition', () => ({
  useNavigateWithTransition: () => vi.fn(),
}));
vi.mock('../forms/NewForm/useNewResourceUI', () => ({
  useNewResourceUI: () => vi.fn(),
}));
vi.mock('@tomic/resource-ui/hooks/useBackToClose', () => ({
  useBackToClose: vi.fn(),
}));
vi.mock('@tomic/resource-ui/components/ResourceGlyph', () => ({
  ResourceGlyph: () => null,
}));

afterEach(() => {
  cleanup();
  select.mockClear();
  store.setServerConnected(false);
  loading = true;
  error = undefined;
  privateDrive = drive;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function picker() {
  return (
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <DropdownContainer>
        <DriveSwitcher />
      </DropdownContainer>
    </ThemeProvider>
  );
}

function openPicker() {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Element.prototype.scrollIntoView = vi.fn();
  const view = render(picker());
  fireEvent.click(screen.getByTitle('Switch Drive'));

  return view;
}

it('waits for the saved list after resolving the home drive and settles on error or sign-out', async () => {
  const view = openPicker();
  expect((await screen.findByRole('status')).textContent).toBe(
    'Loading drives…',
  );
  error = new Error('offline');
  view.rerender(picker());
  expect(screen.queryByRole('status')).toBeNull();
  error = undefined;
  privateDrive = undefined;
  view.rerender(picker());
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps the picker usable while drives load, sync and settle', async () => {
  store.setServerConnected(true);
  const view = openPicker();
  const search = await screen.findByRole('textbox');
  expect(screen.getByRole('status').textContent).toBe('Loading drives…');
  fireEvent.change(search, { target: { value: 'extra' } });
  expect(screen.queryByText('No matching actions')).toBeNull();

  loading = false;
  act(() => store.startDriveSync(drive));
  expect(screen.getByRole('status').textContent).toBe('Syncing drives…');
  act(() => store.finishDriveSync(drive, 4, Date.now()));
  view.rerender(picker());
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('No matching actions')).toBeTruthy();

  fireEvent.change(search, { target: { value: '' } });
  act(() => store.startScheduledSave());
  expect(screen.queryByRole('status')).toBeNull();
  act(() => store.finishScheduledSave());
  act(() => store.setServerConnected(false));
  expect(screen.queryByRole('status')).toBeNull();

  let finish!: () => void;
  act(() => {
    finish = startDriveTransfer('me', drive);
  });
  expect(screen.getByRole('status').textContent).toBe('Syncing drives…');
  fireEvent.click(screen.getByText('Notes'));
  expect(select).toHaveBeenCalledWith(drive);
  act(finish);
});

it('keeps live status in the tooltip and filters by drive name or action', async () => {
  loading = false;
  const status = vi.spyOn(store, 'getDriveSyncStatus');
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Element.prototype.scrollIntoView = vi.fn();
  render(picker());
  expect(status).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTitle('Switch Drive'));
  const search = await screen.findByRole('textbox');
  act(() => store.finishDriveSync(drive, 4, Date.now()));
  const item = screen.getByRole('menuitem', {
    name: /Notes/,
    description: /Last server sync/,
  });
  expect(item.textContent).toBe('Notes');
  expect(item.title).toContain('Local');
  expect(search.getAttribute('aria-activedescendant')).toBe(item.id);
  expect(screen.getByRole('menuitem', { name: 'Sync & devices' })).toBeTruthy();
  act(() => store.failDriveSync(drive, 'refused'));
  expect(item.title).toContain('Server sync failed');
  expect(item.textContent).toBe('Notes');
  fireEvent.change(search, { target: { value: 'Last server sync' } });
  expect(screen.queryByText('Notes')).toBeNull();
  expect(search.hasAttribute('aria-activedescendant')).toBe(false);
  fireEvent.change(search, { target: { value: 'View all' } });
  expect(screen.getByRole('menuitem').textContent).toBe('View all drives');
  fireEvent.change(search, { target: { value: 'notes' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(select).toHaveBeenCalledWith(drive);
});
