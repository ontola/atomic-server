// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { DropdownPortalContext } from '@tomic/ui/components/Dropdown/dropdownContext';
import { buildTheme } from '../../styling';
import { DialogGlobalContextProvider } from '../Dialog/DialogGlobalContextProvider';
import { RootWelcomeLayoutProvider } from '../../context/RootWelcomeLayoutContext';
import { useDriveMenu } from './DriveMenu';
import type { DriveEntry } from './DriveRow';

const mocks = vi.hoisted(() => ({
  unhosted: new Set<string>(),
  backedUp: false as boolean | undefined,
  paired: false,
  forget: vi.fn(),
  destroy: vi.fn(),
  unregister: vi.fn(),
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({
    isUnhostedDrive: (s: string) => mocks.unhosted.has(s),
    getResource: async () => ({ destroy: mocks.destroy }),
    unregisterUnhostedDrive: mocks.unregister,
  }),
}));
vi.mock('../../hooks/useForgetDrive', () => ({
  useForgetDrive: () => mocks.forget,
}));
vi.mock('../../helpers/managed/useVaultBackedUp', () => ({
  useVaultBackedUp: () => mocks.backedUp,
}));
vi.mock('../../hooks/useHasPairedDevice', () => ({
  useHasPairedDevice: () => mocks.paired,
}));

const entry = (
  subject: string,
  over: Partial<DriveEntry> = {},
): DriveEntry => ({
  subject,
  resource: undefined,
  label: subject,
  unavailable: false,
  isPrivate: false,
  selected: false,
  hosting: { kind: 'remote', label: 'Remote' },
  ...over,
});

const entries = [
  entry('did:ad:home', { isPrivate: true }),
  entry('did:ad:recent'),
  entry('did:ad:local'),
  entry('did:ad:broken', { unavailable: true }),
];

function List() {
  const { openMenu, menu } = useDriveMenu();

  return (
    <>
      {entries.map(e => (
        <div key={e.subject} onContextMenu={ev => openMenu(e, ev)}>
          {e.label}
        </div>
      ))}
      {menu}
    </>
  );
}

function show() {
  const portal = document.createElement('div');
  document.body.appendChild(portal);

  return render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <RootWelcomeLayoutProvider>
        <DialogGlobalContextProvider>
          <DropdownPortalContext value={{ current: portal }}>
            <List />
          </DropdownPortalContext>
        </DialogGlobalContextProvider>
      </RootWelcomeLayoutProvider>
    </ThemeProvider>,
  );
}

// jsdom has no modal <dialog>; opening one is all these tests need from it.
HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

afterEach(() => {
  cleanup();
  mocks.unhosted.clear();
  mocks.backedUp = false;
  mocks.paired = false;
  mocks.forget.mockReset();
  mocks.destroy.mockReset();
});

describe('drive menu', () => {
  it('removes a hosted drive from the list without asking', async () => {
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:recent'));
    fireEvent.click(await screen.findByText('Remove from my list'));

    expect(mocks.forget).toHaveBeenCalledWith('did:ad:recent');
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it('removes a drive that fails to load', async () => {
    mocks.unhosted.add('did:ad:broken');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:broken'));
    fireEvent.click(await screen.findByText('Remove from my list'));

    expect(mocks.forget).toHaveBeenCalledWith('did:ad:broken');
  });

  it('offers nothing for the private drive', async () => {
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:home'));

    expect(
      await screen.findByText('Your private drive cannot be removed'),
    ).toBeTruthy();
    expect(screen.queryByText('Remove from my list')).toBeNull();
  });

  it('asks before deleting an unhosted drive, saying it exists only here', async () => {
    mocks.unhosted.add('did:ad:local');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    expect(screen.getByTestId('delete-drive-warning').textContent).toMatch(
      /only on this device/,
    );
    expect(mocks.destroy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete drive' }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalled());
    expect(mocks.unregister).toHaveBeenCalledWith('did:ad:local');
    expect(mocks.forget).toHaveBeenCalledWith('did:ad:local');
  });

  it('does not claim the data is only here when it is backed up', async () => {
    mocks.unhosted.add('did:ad:local');
    mocks.backedUp = true;
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    expect(screen.getByTestId('delete-drive-warning').textContent).not.toMatch(
      /only on this device/,
    );
  });
});
