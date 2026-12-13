import { useSyncExternalStore } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { Spinner } from '@tomic/ui/components/Spinner';
import { styled } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import {
  hasDriveTransfer,
  onDriveTransfersChanged,
} from '../../helpers/driveTransfers';
import { useSyncStatus } from '../SideBar/syncStatus';

/** Omit the subject for the drive list, which can gain entries from any sync. */
export function useDriveActivity(subject?: string) {
  const { agent } = useSettings();
  const status = useSyncStatus();
  const readTransfer = () => hasDriveTransfer(agent?.subject, subject);
  const transferring = useSyncExternalStore(
    onDriveTransfersChanged,
    readTransfer,
    readTransfer,
  );
  const syncing =
    transferring ||
    (status.serverConnected &&
      !!status.syncingDrives?.some(
        drive => !subject || canonicalizeScheme(subject) === drive,
      ));

  return { syncing, status };
}

export function DriveLoading({
  syncing,
  list = false,
}: {
  syncing: boolean;
  list?: boolean;
}) {
  const message = list
    ? syncing
      ? 'Syncing drives…'
      : 'Loading drives…'
    : syncing
      ? 'Syncing…'
      : 'Loading…';

  return (
    <Status role='status'>
      <Spinner size='1.1rem' inheritColor />
      {message}
    </Status>
  );
}

const Status = styled.div`
  display: flex;
  align-items: center;
  gap: 0.6rem;
  padding: 0.55rem 0.75rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;
