import { useSyncExternalStore, type ComponentProps } from 'react';
import { canonicalizeScheme } from '@tomic/lib';
import { useStore } from '@tomic/react';
import { styled } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import {
  hasDriveTransfer,
  onDriveTransfersChanged,
} from '../../helpers/driveTransfers';
import { driveContents } from '../../helpers/driveSyncStatus';
import { useStaysTrue } from '../../hooks/useStaysTrue';
import { useSyncActivity } from '../SideBar/syncStatus';
import { SyncStatusLink } from '../SideBar/SyncStatusLink';

/** How long a connected drive may take to start its first sync. A server that
 *  never starts one must not keep the page loading. */
const SYNC_START_MS = 10_000;

/** Omit the subject for the drive list, which can gain entries from any sync. */
export function useDriveActivity(subject?: string) {
  const { agent } = useSettings();
  const store = useStore();
  const { state, status, arriving } = useSyncActivity();
  const blocked = state === 'blocked';
  const failed = state === 'failed';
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
    /** Drives that could not be restored, with nothing else going on. */
    failed,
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
 * For a list of drives, or of what is in one, that may still fill. As long as
 * anything syncs it is the sync status; otherwise it says what it waits for.
 */
export function DriveLoading({
  syncing,
  unreachable = false,
  list = false,
  place,
  onNavigate,
}: {
  syncing: boolean;
  unreachable?: boolean;
  /** The list of drives, not what is in one. */
  list?: boolean;
  place: ComponentProps<typeof SyncStatusLink>['place'];
  /** To close the menu or sidebar this is in. */
  onNavigate?: () => void;
}) {
  const { state, total } = useSyncActivity();
  const status = <SyncStatusLink place={place} onNavigate={onNavigate} />;

  if (syncing || total > 0 || state === 'blocked') return status;

  if (unreachable)
    return (
      <div>
        {status}
        <Waiting>
          Waiting for the server. What is in this drive appears here once it
          answers.
        </Waiting>
      </div>
    );

  return (
    <Waiting role='status'>{list ? 'Loading drives…' : 'Loading…'}</Waiting>
  );
}

const Waiting = styled.p`
  margin: 0;
  padding: 0.55rem 0.75rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;
