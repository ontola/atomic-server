import { useState, type MouseEvent } from 'react';
import { useStore } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { FaTrash, FaXmark } from 'react-icons/fa6';
// Not the routed menu: its Back entry would be popped by the drive picker
// closing underneath it, which closes this menu as it opens.
import {
  DropdownMenu,
  type DropdownItem,
} from '@tomic/ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { addIf } from '@tomic/resource-ui/helpers/addIf';
import { forgetPeerLink } from '../../helpers/browserPeerSync';
import { useForgetDrive } from '../../hooks/useForgetDrive';
import { DeleteDriveDialog } from './DeleteDriveDialog';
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
  const me = store.getAgent()?.subject;
  // The destroy reaches every linked copy, so only the creator gets Delete.
  const owns = (entry: DriveEntry) =>
    !!me &&
    canonicalizeScheme(entry.resource?.getCreatedBy() ?? '') ===
      canonicalizeScheme(me);

  const openMenu = (entry: DriveEntry, event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const point = { x: event.clientX, y: event.clientY };
    setOpen(prev => ({ entry, point, id: (prev?.id ?? 0) + 1 }));
  };

  const items = (entry: DriveEntry): DropdownItem[] => {
    if (entry.isPrivate) {
      return [
        {
          id: 'drive-private',
          label: 'Your personal drive cannot be removed',
          disabled: true,
          onClick: () => undefined,
        },
      ];
    }

    // One that cannot be read here has nothing to delete, only an entry.
    const deletable = !entry.unavailable && owns(entry);
    // No server lists a drive that none hosts: without an account to put it
    // back from, taking it off the list would strand its data.
    const removable =
      entry.canPutBack || !deletable || !store.isUnhostedDrive(entry.subject);

    return [
      ...addIf(removable, {
        id: 'drive-forget',
        label: 'Remove from my list',
        helper: 'The drive itself stays as it is.',
        icon: <FaXmark />,
        onClick: () => {
          forget(entry.subject);
          // Put back, it goes on syncing with its other devices.
          if (!entry.canPutBack) forgetPeerLink(store, entry.subject);
        },
      }),
      ...addIf(deletable, {
        id: 'drive-delete',
        label: 'Delete drive',
        icon: <FaTrash />,
        danger: true,
        onClick: () => setDeleting(entry),
      }),
    ];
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
          subject={deleting.subject}
          label={deleting.label}
          onClose={() => setDeleting(undefined)}
        />
      )}
    </>
  );

  return { openMenu, menu };
}
