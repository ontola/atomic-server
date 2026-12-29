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
  hosting: 'local',
  backedUp: false as boolean | null | undefined,
  paired: false,
  nodeless: true,
  forget: vi.fn(),
  addDeleted: vi.fn(),
  forgetPeerLink: vi.fn(),
  destroy: vi.fn(),
  unregister: vi.fn(),
}));

vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => ({
    isUnhostedDrive: (s: string) => mocks.unhosted.has(s),
    getResource: async () => ({ destroy: mocks.destroy }),
    unregisterUnhostedDrive: mocks.unregister,
    getAgent: () => ({ subject: 'did:ad:agent:me' }),
    getServerUrl: () => 'https://app.example',
  }),
}));
vi.mock('../../helpers/originNode', () => ({
  isOriginWithoutNode: () => mocks.nodeless,
}));
vi.mock('../../helpers/browserPeerSync', () => ({
  forgetPeerLink: (_store: unknown, drive: string) =>
    mocks.forgetPeerLink(drive),
}));
vi.mock('../../hooks/useForgetDrive', () => ({
  useForgetDrive: () => mocks.forget,
}));
vi.mock('../../hooks/useDeletedDrives', () => ({
  useDeletedDrives: () => [[], mocks.addDeleted],
}));
vi.mock('../../hooks/useDriveHostingStates', () => ({
  useDriveHostingStates: () => ({
    state: () => ({ kind: mocks.hosting, label: '', hint: '', known: true }),
  }),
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
  canPutBack: false,
  selected: false,
  hosting: { kind: 'local', label: 'On this device', hint: '', known: true },
  ...over,
});
// A drive's creator; the other spelling of this agent still counts as it.
const createdBy = (agent: string) =>
  ({
    getCreatedBy: () => agent,
    get: () => undefined,
  }) as unknown as DriveEntry['resource'];
// An old drive, that does not say who made it.
const writtenBy = (...agents: string[]) =>
  ({
    getCreatedBy: () => undefined,
    get: () => agents,
  }) as unknown as DriveEntry['resource'];

const entries = [
  entry('did:ad:home', { isPrivate: true }),
  entry('did:ad:recent'),
  entry('did:ad:local', { resource: createdBy('atomic:agent:me') }),
  entry('did:ad:joined', { resource: createdBy('did:ad:agent:owner') }),
  entry('did:ad:old', {
    resource: writtenBy('atomic:agent:me', 'atomic:agent:them'),
  }),
  entry('did:ad:old-joined', {
    resource: writtenBy('atomic:agent:them', 'atomic:agent:me'),
  }),
  entry('did:ad:broken', { unavailable: true }),
];
const mine = entry('did:ad:mine', {
  resource: createdBy('atomic:agent:me'),
  canPutBack: true,
});

function List() {
  const { openMenu, menu } = useDriveMenu();

  return (
    <>
      {[...entries, mine].map(e => (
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
  mocks.hosting = 'local';
  mocks.backedUp = false;
  mocks.paired = false;
  mocks.nodeless = true;
  mocks.forget.mockReset();
  mocks.forgetPeerLink.mockReset();
  mocks.destroy.mockReset();
  mocks.addDeleted.mockReset();
});

describe('drive menu', () => {
  it('removes a hosted drive from the list without asking', async () => {
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:recent'));
    fireEvent.click(await screen.findByText('Remove from my list'));

    expect(mocks.forget).toHaveBeenCalledWith('did:ad:recent');
    expect(mocks.forgetPeerLink).toHaveBeenCalledWith('did:ad:recent');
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
      await screen.findByText('Your personal drive cannot be removed'),
    ).toBeTruthy();
    expect(screen.queryByText('Remove from my list')).toBeNull();
  });

  it('warns the user that an unhosted drive may be the only copy', async () => {
    mocks.unhosted.add('did:ad:local');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    expect(screen.getByTestId('delete-drive-warning').textContent).toMatch(
      /This may be your only copy/,
    );
    expect(mocks.destroy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete drive' }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalled());
    expect(mocks.unregister).toHaveBeenCalledWith('did:ad:local');
    expect(mocks.forget).toHaveBeenCalledWith('did:ad:local');
    expect(mocks.addDeleted).toHaveBeenCalledWith('did:ad:local');
  });

  it('offers only Delete for an own unhosted drive that cannot be put back', async () => {
    mocks.unhosted.add('did:ad:local');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));

    expect(await screen.findByText('Delete drive')).toBeTruthy();
    expect(screen.queryByText('Remove from my list')).toBeNull();
  });

  it('offers both once an account can put it back, and keeps its peer link', async () => {
    mocks.unhosted.add('did:ad:mine');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:mine'));

    expect(await screen.findByText('Delete drive')).toBeTruthy();
    fireEvent.click(screen.getByText('Remove from my list'));
    expect(mocks.forget).toHaveBeenCalledWith('did:ad:mine');
    expect(mocks.forgetPeerLink).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it('offers Delete for an old drive only to who comes first in its rights', async () => {
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:old'));
    expect(await screen.findByText('Delete drive')).toBeTruthy();
    cleanup();

    show();
    fireEvent.contextMenu(screen.getByText('did:ad:old-joined'));
    expect(await screen.findByText('Remove from my list')).toBeTruthy();
    expect(screen.queryByText('Delete drive')).toBeNull();
  });

  it.each([
    ['server', true],
    ['problem', true],
    // A server of their own, or one that somebody else pays for.
    ['remote', false],
    ['local', false],
  ])(
    'says that Cloud Server stays on only when this account has it (%s)',
    async (kind, says) => {
      mocks.hosting = kind;
      show();
      fireEvent.contextMenu(screen.getByText('did:ad:local'));
      fireEvent.click(await screen.findByText('Delete drive'));

      expect(!!screen.queryByTestId('delete-drive-cloud-server')).toBe(says);
    },
  );

  it('says that deleting a hosted drive deletes it for everybody, and keeps it on the list when that fails', async () => {
    mocks.destroy.mockRejectedValueOnce(new Error('refused'));
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    expect(screen.getByTestId('delete-drive-warning').textContent).toMatch(
      /for everybody who uses it/,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete drive' }));
    await waitFor(() => expect(mocks.destroy).toHaveBeenCalled());
    expect(mocks.forget).not.toHaveBeenCalled();
    expect(mocks.addDeleted).not.toHaveBeenCalled();
  });

  it('offers an invitee only removal, which drops the peer link', async () => {
    mocks.unhosted.add('did:ad:joined');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:joined'));
    fireEvent.click(await screen.findByText('Remove from my list'));

    expect(screen.queryByText('Delete drive')).toBeNull();
    expect(mocks.forget).toHaveBeenCalledWith('did:ad:joined');
    expect(mocks.forgetPeerLink).toHaveBeenCalledWith('did:ad:joined');
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  it.each([
    ['backed up', () => (mocks.backedUp = true)],
    ['backup unknown', () => (mocks.backedUp = null)],
    ['paired', () => (mocks.paired = true)],
    ['maybe on a node', () => (mocks.nodeless = false)],
  ])('does not claim the data is only here when %s', async (_name, arrange) => {
    arrange();
    mocks.unhosted.add('did:ad:local');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    const text = screen.getByTestId('delete-drive-warning').textContent;
    expect(text).not.toMatch(/only copy/);
    expect(text).toMatch(
      /can also remove data from paired devices and Cloud Vault/,
    );
  });

  it('keeps Delete disabled while the backup is being looked up', async () => {
    mocks.backedUp = undefined;
    mocks.unhosted.add('did:ad:local');
    show();
    fireEvent.contextMenu(screen.getByText('did:ad:local'));
    fireEvent.click(await screen.findByText('Delete drive'));

    const confirm = screen.getByRole('button', { name: 'Delete drive' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
  });
});
