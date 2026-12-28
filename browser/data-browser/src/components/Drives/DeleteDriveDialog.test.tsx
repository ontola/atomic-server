// @vitest-environment jsdom
// @wc-ignore-file
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from 'styled-components';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  Agent,
  JSCryptoProvider,
  LoroLoader,
  Store,
  type Resource,
} from '@tomic/react';
import { buildTheme } from '../../styling';
import { DialogGlobalContextProvider } from '../Dialog/DialogGlobalContextProvider';
import { RootWelcomeLayoutProvider } from '../../context/RootWelcomeLayoutContext';
import { DeleteDriveResourceDialog } from './DeleteDriveDialog';

let store: Store;
let drive: Resource;
const forget = vi.hoisted(() => vi.fn());

vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));
vi.mock('@tomic/react', async importOriginal => ({
  ...(await importOriginal<typeof import('@tomic/react')>()),
  useStore: () => store,
}));
vi.mock('../../hooks/useForgetDrive', () => ({ useForgetDrive: () => forget }));
vi.mock('../../hooks/useDeletedDrives', () => ({
  useDeletedDrives: () => [[], vi.fn()],
}));
vi.mock('../../hooks/useDriveHostingStates', () => ({
  useDriveHostingStates: () => ({
    state: () => ({ kind: 'vault', label: '', hint: '', known: true }),
  }),
}));
vi.mock('../../helpers/managed/useVaultBackedUp', () => ({
  useVaultBackedUp: () => true,
}));

// jsdom has no modal <dialog>; opening one is all these tests need from it.
HTMLDialogElement.prototype.showModal = function showModal() {
  this.setAttribute('open', '');
};

HTMLDialogElement.prototype.close = function close() {
  this.removeAttribute('open');
  this.dispatchEvent(new Event('close'));
};

beforeEach(async () => {
  await LoroLoader.initializeLoro();
  const keys = await Agent.generateKeyPair();
  store = new Store({ inMemory: true });
  store.setAgent(
    new Agent(
      new JSCryptoProvider(keys.privateKey),
      `did:ad:agent:${keys.publicKey}`,
    ),
  );
  // As with a free account: Cloud Vault backs it up, no server hosts it.
  await store.createDrive('Home', { unhosted: true });
  drive = await store.createDrive('Garden', {
    unhosted: true,
    personal: false,
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function confirm(onDeleted: () => void) {
  render(
    <ThemeProvider theme={buildTheme(false, '#1b50d8')}>
      <RootWelcomeLayoutProvider>
        <DialogGlobalContextProvider>
          <DeleteDriveResourceDialog
            resource={drive}
            show
            bindShow={() => undefined}
            onDeleted={onDeleted}
          />
        </DialogGlobalContextProvider>
      </RootWelcomeLayoutProvider>
    </ThemeProvider>,
  );
  expect(screen.getByText('Delete Garden?')).toBeTruthy();
  expect(screen.getByTestId('delete-drive-warning').textContent).toMatch(
    /Cloud Vault/,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Delete drive' }));
}

it('deletes a drive without a server from its own menu, and takes it off the lists', async () => {
  // Stands in for the local database, which tests do not have.
  const destroy = vi
    .spyOn(store, 'destroyLocalResource')
    .mockResolvedValue(undefined);
  const onDeleted = vi.fn();
  await confirm(onDeleted);

  await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  expect(destroy.mock.calls[0][0]).toMatchObject({
    subject: drive.subject,
    destroy: true,
  });
  expect(forget).toHaveBeenCalledWith(drive.subject);
  expect(store.isUnhostedDrive(drive.subject)).toBe(false);
});

it('keeps the drive when deleting it fails', async () => {
  const destroy = vi
    .spyOn(store, 'destroyLocalResource')
    .mockRejectedValue(new Error('disk full'));
  await confirm(vi.fn());

  await waitFor(() => expect(destroy).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve));
  expect(forget).not.toHaveBeenCalled();
  expect(store.isUnhostedDrive(drive.subject)).toBe(true);
});
