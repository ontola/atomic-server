import { useEffect, type JSX } from 'react';
import { useStore } from '@tomic/react';
import {
  RESTORE_MISSING_DRIVE,
  type UseVaultBackup,
} from '../../helpers/managed/useVaultBackup';
import { useForgetDrive } from '../../hooks/useForgetDrive';
import {
  ErrorText,
  PillButton,
  Subtitle,
} from '../../views/getting-started/chrome';
import { ResourceNotice } from '../../views/ResourceNotice';
import { ProgressBar } from '../ProgressBar';

/**
 * Subjects whose automatic restore already ran in this page session. Module
 * level on purpose: the offer unmounts whenever the vault status flips or the
 * error page remounts, and a guard inside the component then restarted the
 * whole download about once a second.
 */
const autoRestored = new Set<string>();

/** Forget which drives were restored automatically (tests). */
export const resetAutoRestored = (): void => autoRestored.clear();

/**
 * The page for a drive this device cannot open while the vault holds a backup
 * of exactly this drive ({@link canRestoreFromVault}): the restore, its
 * progress, and what went wrong with it.
 *
 * The connect-device step makes the same offer at sign-in, but not everyone
 * arrives through sign-in: a bookmark, a shared link, or a session that
 * outlived its data all end up here instead.
 */
export function VaultRestoreAction({
  subject,
  vault,
  autoStart = false,
  error: openError,
}: {
  subject: string;
  vault: UseVaultBackup;
  /**
   * Restore as soon as this renders. Only for the drive that is open. Any
   * other drive waits for a click: deleting a drive leaves its backup in the
   * vault, and an old link must not bring that drive back by itself.
   */
  autoStart?: boolean;
  /** Why the drive could not be opened, for the technical details. */
  error?: Error;
}): JSX.Element {
  const store = useStore();
  const signedIn = !!store.getAgent();
  const { busy, error, restore, restoreProgress } = vault;
  const start = autoStart && signedIn && !busy && !error;

  // Someone who lands on a drive with a backup wants the drive, not a choice.
  // Once per subject: after a failure the button below offers the retry, so a
  // persistent failure cannot become a loop.
  useEffect(() => {
    if (!start || autoRestored.has(subject)) return;

    autoRestored.add(subject);
    void restore();
  }, [start, restore, subject]);

  const name =
    vault.status.state === 'on' ? vault.status.enrollment.drive_name : null;

  if (busy) {
    const percentage = Math.round((restoreProgress ?? 0) * 100);

    return (
      <ResourceNotice
        busy
        title={
          name
            ? `Bringing “${name}” to this device`
            : 'Bringing this drive to this device'
        }
        subject={subject}
        error={openError}
        data-testid='vault-restore-offer'
      >
        <ProgressBar value={percentage} />
        <Subtitle role='status'>
          Restoring from Cloud Vault: {percentage}%
        </Subtitle>
        <Subtitle>It opens by itself when it is ready.</Subtitle>
      </ResourceNotice>
    );
  }

  return (
    <ResourceNotice
      title={
        error
          ? 'This drive could not be restored'
          : name
            ? `Drive “${name}” isn't on this device yet`
            : "This drive isn't on this device yet"
      }
      subject={subject}
      error={openError}
      data-testid='vault-restore-offer'
      actions={
        <>
          <PillButton
            data-testid='vault-restore-now'
            onClick={() => void restore()}
          >
            {error ? 'Try again' : 'Restore from Cloud Vault'}
          </PillButton>
          {error?.startsWith(RESTORE_MISSING_DRIVE) && (
            <ForgetDriveButton subject={subject} />
          )}
        </>
      }
    >
      {error ? (
        <ErrorText role='alert'>
          {/ClientDb/.test(error)
            ? "This device's storage isn't responding. Close other atomic.place windows or tabs, then try again."
            : error}
        </ErrorText>
      ) : (
        <Subtitle>There is an encrypted backup of it in Cloud Vault.</Subtitle>
      )}
    </ResourceNotice>
  );
}

/**
 * Its own component so the hooks behind it (private drive lookup, navigation)
 * only run once the button is shown: every other unavailable drive, including
 * a second device that is still signed out, must not pay for them.
 */
function ForgetDriveButton({ subject }: { subject: string }): JSX.Element {
  const forget = useForgetDrive();

  return (
    <PillButton
      subtle
      data-testid='vault-forget-drive'
      onClick={() => forget(subject, true)}
    >
      Remove from my drives
    </PillButton>
  );
}

/** True when the vault holds a backup this device can restore. */
export function canRestoreFromVault(vault: UseVaultBackup): boolean {
  return (
    vault.status.state === 'on' && vault.status.details.confirmed_objects > 0
  );
}
