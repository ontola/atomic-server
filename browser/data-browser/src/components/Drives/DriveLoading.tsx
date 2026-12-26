import { useSyncExternalStore } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { Link } from '@tanstack/react-router';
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
import { paths } from '../../routes/paths';
import { getSyncLabel, useSyncActivity } from '../SideBar/syncStatus';

/** How long a connected drive may take to start its first sync. A server that
 *  never starts one must not keep the page loading. */
const SYNC_START_MS = 10_000;

/** Omit the subject for the drive list, which can gain entries from any sync. */
export function useDriveActivity(subject?: string) {
  const { agent } = useSettings();
  const store = useStore();
  const { state, status, arriving } = useSyncActivity();
  const blocked = state === 'blocked';
  const readTransfer = () => hasDriveTransfer(agent?.subject, subject);
  const fetchingThis = useSyncExternalStore(
    onDriveTransfersChanged,
    readTransfer,
    readTransfer,
  );
  const syncing =
    fetchingThis ||
    (status.serverConnected &&
      !!status.syncingDrives?.some(
        drive => !subject || canonicalizeScheme(subject) === drive,
      ));
  const contents = subject
    ? driveContents(store, subject, status)
    : /* @wc-ignore */ 'known';
  const starting = !syncing && contents === 'starting';
  const neverStarted = useStaysTrue(starting, SYNC_START_MS);
  const unreachable = !fetchingThis && contents === 'unreachable';

  return {
    syncing,
    status,
    /** This or another drive is being restored or paired. */
    arriving,
    /** Another tab keeps what this device has from being read. */
    blocked,
    /** Its server has not been reached, so an empty list proves nothing. */
    unreachable,
    /** An empty list may still fill: do not call the drive empty yet. */
    fetching: syncing || blocked || unreachable || (starting && !neverStarted),
    /** More than an ordinary reconcile: a restore, a pairing, or the first
     *  sync of this session. */
    filling: fetchingThis || (syncing && contents !== 'known'),
  };
}

/**
 * Says that drives are still coming in, and leads to the Sync settings. The
 * sync button at the bottom of the sidebar is the one that spins, so this only
 * does with `spinner`, for where that button is not on the screen.
 */
export function DriveLoading({
  syncing,
  unreachable = false,
  list = false,
  spinner = false,
  onNavigate,
}: {
  syncing: boolean;
  unreachable?: boolean;
  list?: boolean;
  spinner?: boolean;
  /** To close the menu or sidebar this is in. */
  onNavigate?: () => void;
}) {
  const activity = useSyncActivity();
  const several = activity.total > 1;
  const message =
    activity.state === 'blocked' || (syncing && several)
      ? getSyncLabel(activity)
      : list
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
      <SyncLink
        to={paths.sync}
        title='Open the sync settings'
        onClick={onNavigate}
      >
        {spinner && <Spinner size='1.1rem' inheritColor />}
        <span>{message}</span>
      </SyncLink>
    </Status>
  );
}

const Status = styled.div`
  padding: 0.55rem 0.75rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;

const SyncLink = styled(Link)`
  display: inline-flex;
  align-items: center;
  gap: 0.6rem;
  color: inherit;
  text-decoration: none;

  &:hover {
    text-decoration: underline;
  }
`;
