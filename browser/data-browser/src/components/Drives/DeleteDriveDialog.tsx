import { useStore } from '@tomic/react';
import toast from 'react-hot-toast';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import type { DeleteDialogProps } from '@tomic/resource-ui/components/ResourceContextMenu/deleteDialogRegistry';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { useVaultBackedUp } from '../../helpers/managed/useVaultBackedUp';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { useDeletedDrives } from '../../hooks/useDeletedDrives';
import { useDriveHostingStates } from '../../hooks/useDriveHostingStates';
import { useForgetDrive } from '../../hooks/useForgetDrive';
import { useHasPairedDevice } from '../../hooks/useHasPairedDevice';

interface DeleteDriveDialogProps {
  subject: string;
  label: string;
  onClose: () => void;
  onDeleted?: () => void;
}

/**
 * Asks before deleting a drive for real, with everything in it, and then takes
 * it off every list. Mount it only while it is open: the hooks behind it ask
 * the account where the drive is kept.
 */
export function DeleteDriveDialog({
  subject,
  label,
  onClose,
  onDeleted,
}: DeleteDriveDialogProps) {
  const store = useStore();
  const forget = useForgetDrive();
  const [, addDeleted] = useDeletedDrives();
  const hosting = useDriveHostingStates().state(subject);
  const backedUp = useVaultBackedUp(subject, true);
  const paired = useHasPairedDevice(subject);
  const unhosted = store.isUnhostedDrive(subject);
  // "Only on this device" only when known: no backup, no pairing, no server
  // copy (a drive made local keeps one on its node: needs a node-less origin).
  const onlyHere =
    backedUp === false &&
    !paired &&
    hosting.known &&
    hosting.kind === 'local' &&
    isOriginWithoutNode(store.getServerUrl());

  // Only a Cloud Server of this person's own account has these states: not one
  // that somebody else pays for, nor a server of their own.
  const cloudServer = hosting.kind === 'server' || hosting.kind === 'problem';

  const deleteDrive = async () => {
    try {
      const resource = await store.getResource(subject);
      await resource.destroy();
      store.unregisterUnhostedDrive(subject);
      addDeleted(subject);
      forget(subject);
      onDeleted?.();
    } catch (e) {
      toast.error(`Could not delete ${label}: ${(e as Error).message}`);
    }
  };

  return (
    <ConfirmationDialog
      show
      title={`Delete ${label}?`}
      confirmLabel='Delete drive'
      theme={ConfirmationDialogTheme.Alert}
      confirmDisabled={unhosted && backedUp === undefined}
      onConfirm={() => void deleteDrive()}
      bindShow={show => {
        if (!show) onClose();
      }}
    >
      <p data-testid='delete-drive-warning'>
        {!unhosted
          ? 'This deletes the drive and everything in it, for everybody who uses it. This cannot be undone.'
          : onlyHere
            ? 'No backup or paired device was found. This may be your only copy. Deleting this drive cannot be undone.'
            : 'Deleting this drive cannot be undone. It can also remove data from paired devices and Cloud Vault.'}
      </p>
      {cloudServer && (
        <p data-testid='delete-drive-cloud-server'>
          Cloud Server and any subscription for this drive stay on until you
          stop them in your atomic.place account.
        </p>
      )}
    </ConfirmationDialog>
  );
}

/** The same dialog for Delete in the menu of the drive itself. */
export function DeleteDriveResourceDialog({
  resource,
  show,
  bindShow,
  onDeleted,
}: DeleteDialogProps) {
  if (!show) return null;

  return (
    <DeleteDriveDialog
      subject={resource.subject}
      label={driveDisplayName(resource.title, resource.subject)}
      onClose={() => bindShow(false)}
      onDeleted={() => onDeleted(undefined)}
    />
  );
}
