import type { JSX, ReactNode } from 'react';
import {
  canonicalizeScheme,
  isAtomicIdentifier,
  isNotFound,
  isServerUnreachable,
  isTransportError,
  useStore,
} from '@tomic/react';
import { hintedDrive } from '../components/BreadCrumbs';
import { useTaskTimer } from '../components/MyTasks/TaskTimerControl';
import {
  DatabaseBlockedNotice,
  useDatabaseBlocked,
} from '../components/DatabaseBlockedNotice';
import { Spinner } from '../components/Spinner';
import {
  VaultRestoreAction,
  canRestoreFromVault,
} from '../components/Vault/VaultRestoreAction';
import { useSettings } from '../helpers/AppSettings';
import { useDriveVault } from '../helpers/managed/useDriveVault';
import { useDesktopDriveRoute } from '../hooks/useDesktopDriveRoute';
import { useKeepRetrying } from '../hooks/useKeepRetrying';
import { Landing, PillButton, Subtitle } from './getting-started/chrome';
import { ResourceNotice } from './ResourceNotice';

/**
 * For a resource this device cannot show right now: a page that is not found,
 * a server that cannot be reached, or a whole drive this device holds no copy
 * of. Says which, keeps retrying, and offers the vault when it has a backup.
 */
export function DriveUnavailable({
  subject,
  error,
  drive = false,
  vault = false,
  action,
  children,
}: {
  subject: string;
  /** Absent for a drive placeholder that timed out. */
  error?: Error;
  /** This is known to be a drive (or part of one) this device lacks. */
  drive?: boolean;
  /**
   * The agent's own private drive or something in it. That drive lives on the
   * person's devices, so it is never "not on this device", only not arrived.
   */
  vault?: boolean;
  /** The way out, next to Retry. */
  action?: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  const store = useStore();
  const { agent } = useSettings();
  const blocked = useDatabaseBlocked();
  const route = useDesktopDriveRoute(subject);
  // A slow placeholder isn't evidence of a missing copy. Keep retrying the
  // read, but don't start a restore unless the read actually failed.
  const canRecover = !!agent && !!error && route === 'default';
  const driveVault = useDriveVault(canRecover ? subject : null);
  const hasBackup = canRecover && canRestoreFromVault(driveVault);
  const unreachable = isTransportError(error);
  const missing = isNotFound(error) && isAtomicIdentifier(subject);
  const timer = useTaskTimer();
  const timedIn =
    timer && canonicalizeScheme(timer.task) === canonicalizeScheme(subject)
      ? timer.drive
      : undefined;
  const { settling, retrying, retry, lookup } = useKeepRetrying(subject, {
    // The current drive is only a guess: the page can be of another one.
    drive: timedIn ?? hintedDrive(subject) ?? store.getDrive(),
    // A restore writes the drive piece by piece: don't open half of it.
    enabled:
      route !== 'checking' &&
      !driveVault.busy &&
      // Only a web address that answers "not found" is final.
      (drive || missing || !isNotFound(error)),
    quick: !!error,
    hold: canRecover && driveVault.status.state === 'loading',
  });

  // Nothing on this device can be read, which says nothing about this page.
  if (blocked) {
    return (
      <Landing>
        <DatabaseBlockedNotice />
      </Landing>
    );
  }

  if (hasBackup) {
    return (
      <VaultRestoreAction
        subject={subject}
        vault={driveVault}
        autoStart={drive}
        error={error}
      />
    );
  }

  if (route === 'checking' || settling) return <Spinner centered />;

  const [title, explanation] = (() => {
    if (route === 'remote') {
      return [
        'This drive could not be loaded',
        'It opens as soon as its server answers.',
      ];
    }

    if (vault) {
      return [
        "This item hasn't reached this device yet",
        'Your personal drive is kept on your devices. It will appear here once the server or your other device answers.',
      ];
    }

    if (drive) {
      return [
        "This drive isn't on this device yet",
        store.isUnhostedSubject(subject)
          ? "This drive isn't connected to a server, so it syncs directly between devices. Open it on a device that has it, and it will arrive here."
          : isServerUnreachable(error)
            ? "This device can't reach the drive's server, and it hasn't kept a copy of it. It will open as soon as the server answers."
            : "This device hasn't kept a copy of the drive and isn't connected to its server yet. It will open as soon as the server answers.",
      ];
    }

    // What the app heard when it looked for the page.
    if (lookup === 'deleted') {
      return ['This page no longer exists', 'It was deleted on this device.'];
    }

    if (lookup === 'refused') {
      return [
        'This account does not have access',
        'You’re signed in, but this account cannot read this resource. Open it with the account that owns it, or ask its owner to share it with you.',
      ];
    }

    if (lookup === 'notFound') {
      return [
        'This page could not be found',
        'It is not on this device, and the server does not have it either. It may have been deleted.',
      ];
    }

    if (lookup === 'noServer') {
      return [
        'This page could not be found',
        'It is not on this device, and its drive has no server to ask. It may have been deleted, or another device still has to sync it.',
      ];
    }

    if (unreachable || lookup === 'unreachable') {
      return [
        'The server did not answer',
        'This page is not stored on this device, and its server could not be reached. The app keeps trying, and the page opens as soon as the server answers.',
      ];
    }

    if (missing) {
      return [
        'This page could not be found',
        'It may have been deleted, or it has not been synced to this device yet. The app keeps looking, and the page opens as soon as it is found.',
      ];
    }

    return isNotFound(error)
      ? [
          'This page could not be found',
          'It may have been deleted or moved to another address.',
        ]
      : [
          'This page could not be opened',
          'Something went wrong while loading it. The app keeps trying. You can report the error under Technical details.',
        ];
  })();

  return (
    <ResourceNotice
      title={title}
      subject={subject}
      error={error}
      data-testid='drive-unavailable'
      actions={
        <>
          <PillButton onClick={() => void retry()} disabled={retrying}>
            {retrying ? 'Retrying…' : 'Retry'}
          </PillButton>
          {action}
        </>
      }
    >
      <Subtitle>{explanation}</Subtitle>
      {children}
    </ResourceNotice>
  );
}
