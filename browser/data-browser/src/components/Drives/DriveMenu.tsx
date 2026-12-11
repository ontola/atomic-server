import { useState, type JSX, type MouseEvent } from 'react';
import { useStore } from '@tomic/react';
import { FaTrash, FaXmark } from 'react-icons/fa6';
import toast from 'react-hot-toast';
import {
  DropdownMenu,
  type DropdownItem,
} from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useVaultBackedUp } from '../../helpers/managed/useVaultBackedUp';
import { useForgetDrive } from '../../hooks/useForgetDrive';
import { useHasPairedDevice } from '../../hooks/useHasPairedDevice';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import type { DriveEntry } from './DriveRow';

/** Which removal a drive gets. The private drive gets none. */
export function driveRemoval(
  entry: Pick<DriveEntry, 'isPrivate' | 'unavailable'>,
  unhosted: boolean,
): 'none' | 'forget' | 'delete' {
  if (entry.isPrivate) return 'none';

  // A drive no server hosts has nowhere else to be listed from: taking it off
  // the list would strand its data, so it is deleted instead (after asking).
  // One that cannot be read here has nothing to delete, only an entry.
  return unhosted && !entry.unavailable ? 'delete' : 'forget';
}

/**
 * The right-click menu of a drive in a drive list (the picker, the Drives
 * settings), and the confirmation its delete asks for. Render `menu`
 * somewhere that stays mounted while the list's own menu closes.
 */
export function useDriveMenu(
  entryFor: (subject: string) => DriveEntry | undefined,
) {
  const store = useStore();
  const { drive, setDrive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const navigate = useNavigateWithTransition();
  const forget = useForgetDrive();
  const [open, setOpen] = useState<{
    entry: DriveEntry;
    point: { x: number; y: number };
    id: number;
  }>();
  const [deleting, setDeleting] = useState<DriveEntry>();

  const leave = (subject: string) => {
    if (subject !== drive || !privateDrive) return;

    setDrive(privateDrive);
    navigate(constructOpenURL(privateDrive));
  };

  const deleteDrive = async (entry: DriveEntry) => {
    try {
      const resource = await store.getResource(entry.subject);
      await resource.destroy();
      store.unregisterUnhostedDrive(entry.subject);
      forget(entry.subject);
      leave(entry.subject);
    } catch (e) {
      toast.error(`Could not delete ${entry.label}: ${(e as Error).message}`);
    }
  };

  const openMenu = (
    subject: string,
    event: Pick<MouseEvent, 'clientX' | 'clientY'> &
      Partial<Pick<MouseEvent, 'preventDefault' | 'stopPropagation'>>,
  ) => {
    const entry = entryFor(subject);
    event.preventDefault?.();
    event.stopPropagation?.();

    if (!entry) return;

    const point = { x: event.clientX, y: event.clientY };
    setOpen(prev => ({ entry, point, id: (prev?.id ?? 0) + 1 }));
  };

  const items = (entry: DriveEntry): DropdownItem[] => {
    switch (driveRemoval(entry, store.isUnhostedDrive(entry.subject))) {
      case 'none':
        return [
          {
            id: 'drive-private',
            label: 'Your private drive cannot be removed',
            disabled: true,
            onClick: () => undefined,
          },
        ];
      case 'delete':
        return [
          {
            id: 'drive-delete',
            label: 'Delete drive',
            icon: <FaTrash />,
            danger: true,
            onClick: () => setDeleting(entry),
          },
        ];
      default:
        return [
          {
            id: 'drive-forget',
            label: 'Remove from my list',
            helper: 'The drive itself stays as it is.',
            icon: <FaXmark />,
            onClick: () => {
              forget(entry.subject);
              leave(entry.subject);
            },
          },
        ];
    }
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
          items={items(open.entry)}
        />
      )}
      {deleting && (
        <DeleteDriveDialog
          entry={deleting}
          onConfirm={() => void deleteDrive(deleting)}
          onClose={() => setDeleting(undefined)}
        />
      )}
    </>
  );

  return { openMenu, menu };
}

/**
 * Asks before deleting a drive no server hosts. Says the data exists only on
 * this device exactly when that is true: no Cloud Vault backup and no paired
 * device for it.
 */
function DeleteDriveDialog({
  entry,
  onConfirm,
  onClose,
}: {
  entry: DriveEntry;
  onConfirm: () => void;
  onClose: () => void;
}): JSX.Element {
  const backedUp = useVaultBackedUp(entry.subject, true);
  const paired = useHasPairedDevice(entry.subject);
  const onlyHere = backedUp === false && !paired;

  return (
    <ConfirmationDialog
      show
      title={`Delete ${entry.label}?`}
      confirmLabel='Delete drive'
      theme={ConfirmationDialogTheme.Alert}
      onConfirm={onConfirm}
      bindShow={show => {
        if (!show) onClose();
      }}
    >
      <p data-testid='delete-drive-warning'>
        {onlyHere
          ? 'This drive exists only on this device. Deleting it removes its data for good: there is no other copy.'
          : 'Deleting this drive cannot be undone.'}
      </p>
    </ConfirmationDialog>
  );
}
