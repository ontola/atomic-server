import { useEffect, useState, useSyncExternalStore, type JSX } from 'react';
import { StoreEvents, type StoreSyncStatus, useStore } from '@tomic/react';
import { FaWifi, FaArrowsRotate, FaCircleExclamation } from 'react-icons/fa6';
import { MdSignalWifiOff } from 'react-icons/md';
import { styled, keyframes } from 'styled-components';
import { useSettings } from '../../helpers/AppSettings';
import { useDatabaseBlocked } from '../DatabaseBlockedNotice';
import {
  getDriveTransfers,
  onDriveTransfersChanged,
  type DriveTransfers,
} from '../../helpers/driveTransfers';
import { isOriginWithoutNode } from '../../helpers/originNode';
import { usePeerLinkStatus } from '../BrowserPeerPanel';

/** The store's sync status, kept up to date as connection and sync change. */
export function useSyncStatus(): StoreSyncStatus {
  const store = useStore();
  const [status, setStatus] = useState<StoreSyncStatus>(() =>
    store.getSyncStatus(),
  );

  useEffect(() => {
    const refresh = () => setStatus(store.getSyncStatus());
    const unsubConnection = store.on(StoreEvents.ConnectionChanged, refresh);
    const unsubSync = store.on(StoreEvents.SyncStatusChanged, next =>
      setStatus(next),
    );
    const unsubDrive = store.on(StoreEvents.DriveChanged, refresh);
    const unsubServer = store.on(StoreEvents.ServerURLChanged, refresh);

    return () => {
      unsubConnection();
      unsubSync();
      unsubDrive();
      unsubServer();
    };
  }, [store]);

  return status;
}

/**
 * Everything the app knows about syncing: what the store does with a server,
 * and the drives that arrive another way (Cloud Vault, another device). Every
 * place that says something about syncing reads this.
 */
export interface SyncActivity extends DriveTransfers {
  state: 'blocked' | 'busy' | 'failed' | 'idle';
  /** Drives are coming in, other than by an ordinary sync with a server. */
  arriving: boolean;
  status: StoreSyncStatus;
  /** Devices that the open drive syncs with directly, without a server. */
  directPeers: number;
}

export function useSyncActivity(): SyncActivity {
  const { agent } = useSettings();
  const status = useSyncStatus();
  const read = () => getDriveTransfers(agent?.subject);
  const transfers = useSyncExternalStore(onDriveTransfersChanged, read, read);
  const blocked = useDatabaseBlocked();
  const directPeers = usePeerLinkStatus(status.drive)?.connected;

  return combineSyncActivity(status, transfers, blocked, directPeers);
}

export function combineSyncActivity(
  status: StoreSyncStatus,
  transfers: DriveTransfers,
  blocked = false,
  directPeers = 0,
): SyncActivity {
  const arriving = transfers.total > 0;
  const withServer = status.serverConnected
    ? (status.syncingDrives ?? []).filter(d => d !== transfers.current?.drive)
    : [];

  return {
    ...transfers,
    arriving,
    status,
    directPeers,
    total: transfers.total + withServer.length,
    // A sync with a server does not say how far it is.
    fraction: withServer.length ? undefined : transfers.fraction,
    current:
      transfers.current ??
      (withServer[0] ? { drive: withServer[0] } : undefined),
    state: blocked
      ? 'blocked'
      : arriving || (status.serverConnected && status.syncInProgress)
        ? 'busy'
        : transfers.failed.length
          ? 'failed'
          : 'idle',
  };
}

/** Whether no server is expected, as opposed to one that does not answer. */
function hasNoServer(status: StoreSyncStatus): boolean {
  return !status.serverConnected && isOriginWithoutNode(status.serverUrl);
}

/** Whether another device stands in for the server that is not there. */
function syncsDirectly({ status, directPeers }: SyncActivity): boolean {
  return !status.serverConnected && directPeers > 0;
}

export function getSyncIcon(activity: SyncActivity): JSX.Element {
  const { state, status } = activity;

  if (state === 'busy') return <SyncingIcon />;

  if (state !== 'idle') {
    return (
      <WarningIcon>
        <FaCircleExclamation aria-hidden />
      </WarningIcon>
    );
  }

  const direct = syncsDirectly(activity);

  // The app's own address runs no server: there is nothing to be offline from.
  if (hasNoServer(status) && !direct) return <FaArrowsRotate title='Sync' />;

  if (!status.serverConnected && !direct) {
    return (
      <OfflineIcon>
        <MdSignalWifiOff title='Offline' />
      </OfflineIcon>
    );
  }

  if (status.blockedCount > 0) {
    return (
      <WarningIcon>
        <FaCircleExclamation title='Changes could not sync' />
      </WarningIcon>
    );
  }

  // What waits for a server did reach the other device.
  if (status.pendingDirtyCount > 0 && !direct) {
    return (
      <WarningIcon>
        <FaCircleExclamation title='Changes pending' />
      </WarningIcon>
    );
  }

  return <FaWifi title='Connected' />;
}

/** The one sign that something syncs: the arrows, turning. */
export function SyncingIcon(): JSX.Element {
  return (
    <SpinningIcon aria-hidden data-testid='sync-spinner'>
      <FaArrowsRotate />
    </SpinningIcon>
  );
}

/**
 * Whether the sidebar shows its warning icon: changes that could not sync, or
 * that wait with nothing else going on. The Sync page's banner explains it.
 */
export function hasSyncWarning(activity: SyncActivity): boolean {
  const { state, status } = activity;
  if (state !== 'idle') return false;

  return status.serverConnected
    ? status.blockedCount > 0 || status.pendingDirtyCount > 0
    : syncsDirectly(activity) && status.blockedCount > 0;
}

export function getSyncLabel(activity: SyncActivity): string {
  const { state, status, done, total, directPeers } = activity;

  if (state === 'blocked') return 'Another tab blocks your data';
  if (state === 'failed') return 'Not all drives could be restored';

  if (state === 'busy') {
    return total > 1 ? `Syncing, ${done} of ${total} drives done` : 'Syncing…';
  }

  const direct = syncsDirectly(activity);

  if (hasNoServer(status) && !direct) return 'No other device connected';
  if (!status.serverConnected && !direct) return 'Offline';

  if (status.blockedCount > 0)
    return `${status.blockedCount} changes could not sync (no access)`;

  if (direct) {
    return directPeers === 1
      ? 'Connected to 1 device'
      : `Connected to ${directPeers} devices`;
  }

  if (status.pendingDirtyCount > 0)
    return `${status.pendingDirtyCount} changes pending`;

  return 'Connected';
}

const spin = keyframes`
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
`;

const SpinningIcon = styled.span`
  color: ${p => p.theme.colors.main};
  display: inline-flex;
  animation: ${spin} 1s linear infinite;

  /* The words next to it, or its title, still say what is going on. */
  @media (prefers-reduced-motion: reduce) {
    animation: none;
  }
`;

const WarningIcon = styled.span`
  color: ${p => p.theme.colors.warning};
  display: inline-flex;
`;

const OfflineIcon = styled.span`
  color: ${p => p.theme.colors.alert};
  display: inline-flex;
`;
