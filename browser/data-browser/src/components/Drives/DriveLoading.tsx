import { useSyncExternalStore } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { Spinner } from '@tomic/ui/components/Spinner';
import { styled } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import {
  hasDriveTransfer,
  onDriveTransfersChanged,
} from '../../helpers/driveTransfers';
import { driveContents } from '../../helpers/driveSyncStatus';
import { useStaysTrue } from '../../hooks/useStaysTrue';
import { useSyncStatus } from '../SideBar/syncStatus';

/** How long a connected drive may take to start its first sync. A server that
 *  never starts one must not keep the page loading. */
const SYNC_START_MS = 10_000;

/** Omit the subject for the drive list, which can gain entries from any sync. */
export function useDriveActivity(subject?: string) {
  const { agent } = useSettings();
  const store = useStore();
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
  const contents = subject
    ? driveContents(store, subject, status)
    : /* @wc-ignore */ 'known';
  const starting = !syncing && contents === 'starting';
  const neverStarted = useStaysTrue(starting, SYNC_START_MS);
  const unreachable = !transferring && contents === 'unreachable';

  return {
    syncing,
    status,
    /** Its server has not been reached, so an empty list proves nothing. */
    unreachable,
    /** An empty list may still fill: do not call the drive empty yet. */
    fetching: syncing || unreachable || (starting && !neverStarted),
    /** More than an ordinary reconcile: a restore, a pairing, or the first
     *  sync of this session. */
    filling: transferring || (syncing && contents !== 'known'),
  };
}

export function DriveLoading({
  syncing,
  unreachable = false,
  list = false,
}: {
  syncing: boolean;
  unreachable?: boolean;
  list?: boolean;
}) {
  const message = list
    ? syncing
      ? 'Syncing drives…'
      : 'Loading drives…'
    : syncing
      ? 'Syncing…'
      : unreachable
        ? 'Waiting for the server. What is in this drive appears here once it answers.'
        : 'Loading…';

  return (
    <Status role='status'>
      <Spinner size='1.1rem' inheritColor />
      <span>{message}</span>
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
