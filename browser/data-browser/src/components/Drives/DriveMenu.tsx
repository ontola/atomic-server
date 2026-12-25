import { useState, type MouseEvent } from 'react';
import { useStore } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { FaTrash, FaXmark } from 'react-icons/fa6';
import toast from 'react-hot-toast';
// Not the routed menu: its Back entry would be popped by the drive picker
// closing underneath it, which closes this menu as it opens.
import {
  DropdownMenu,
  type DropdownItem,
} from '@tomic/ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { useVaultBackedUp } from '../../helpers/managed/useVaultBackedUp';
import { forgetPeerLink } from '../../helpers/browserPeerSync';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { useForgetDrive } from '../../hooks/useForgetDrive';
import { useHasPairedDevice } from '../../hooks/useHasPairedDevice';
import type { DriveEntry } from './DriveRow';

/**
 * The right-click menu of a drive in a drive list (the picker, the Drives
 * settings), and the confirmation its delete asks for. Render `menu`
 * somewhere that stays mounted while the list's own menu closes.
 */
export function useDriveMenu() {
  const store = useStore();
  const forget = useForgetDrive();
  const [open, setOpen] = useState<{
    entry: DriveEntry;
    point: { x: number; y: number };
    id: number;
  }>();
  const [deleting, setDeleting] = useState<DriveEntry>();
  // "Only on this device" only when known: no backup, no pairing, no server
  // copy (a drive made local keeps one on its node: needs a node-less origin).
  const backedUp = useVaultBackedUp(deleting?.subject, !!deleting);
  const paired = useHasPairedDevice(deleting?.subject);
  const onlyHere =
    backedUp === false &&
    !paired &&
    !!deleting?.hosting.known &&
    deleting.hosting.kind === 'local' &&
    isOriginWithoutNode(store.getServerUrl());
  const me = store.getAgent()?.subject;
  // The destroy reaches every linked copy, so only the creator gets Delete.
  const owns = (entry: DriveEntry) =>
    !!me &&
    canonicalizeScheme(entry.resource?.getCreatedBy() ?? '') ===
      canonicalizeScheme(me);

  const deleteDrive = async (entry: DriveEntry) => {
    try {
      const resource = await store.getResource(entry.subject);
      await resource.destroy();
      store.unregisterUnhostedDrive(entry.subject);
      forget(entry.subject);
    } catch (e) {
      toast.error(`Could not delete ${entry.label}: ${(e as Error).message}`);
    }
  };

  const openMenu = (entry: DriveEntry, event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const point = { x: event.clientX, y: event.clientY };
    setOpen(prev => ({ entry, point, id: (prev?.id ?? 0) + 1 }));
  };

  // The private drive gets no removal. A drive no server hosts has nowhere
  // else to be listed from: taking it off the list would strand its data, so
  // it is deleted instead (after asking). One that cannot be read here has
  // nothing to delete, only an entry.
  const item = (entry: DriveEntry): DropdownItem =>
    entry.isPrivate
      ? {
          id: 'drive-private',
          label: 'Your personal drive cannot be removed',
          disabled: true,
          onClick: () => undefined,
        }
      : store.isUnhostedDrive(entry.subject) &&
          !entry.unavailable &&
          owns(entry)
        ? {
            id: 'drive-delete',
            label: 'Delete drive',
            icon: <FaTrash />,
            danger: true,
            onClick: () => setDeleting(entry),
          }
        : {
            id: 'drive-forget',
            label: 'Remove from my list',
            helper: 'The drive itself stays as it is.',
            icon: <FaXmark />,
            onClick: () => {
              forget(entry.subject);
              forgetPeerLink(store, entry.subject);
            },
          };

  const menu = (
    <>
      {open && (
        <DropdownMenu
          // Each open remounts, so the trigger fires again at the new point.
          key={open.id}
          Trigger={AutoOpenTrigger}
          anchorPoint={open.point}
          searchable={false}
          items={[item(open.entry)]}
        />
      )}
      {deleting && (
        <ConfirmationDialog
          show
          title={`Delete ${deleting.label}?`}
          confirmLabel='Delete drive'
          theme={ConfirmationDialogTheme.Alert}
          confirmDisabled={backedUp === undefined}
          onConfirm={() => void deleteDrive(deleting)}
          bindShow={show => {
            if (!show) setDeleting(undefined);
          }}
        >
          <p data-testid='delete-drive-warning'>
            {onlyHere
              ? 'No backup or paired device was found. This may be your only copy. Deleting this drive cannot be undone.'
              : 'Deleting this drive cannot be undone. It can also remove data from paired devices and Cloud Vault.'}
          </p>
        </ConfirmationDialog>
      )}
    </>
  );

  return { openMenu, menu };
}
