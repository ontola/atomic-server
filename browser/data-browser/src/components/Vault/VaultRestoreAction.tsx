import { FaRotateLeft } from 'react-icons/fa6';
import { canonicalizeScheme } from '@tomic/lib';
import { styled } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { useEffect } from 'react';
import { useStore } from '@tomic/react';
import { useDriveVault } from '../../helpers/managed/useDriveVault';
import {
  RESTORE_MISSING_DRIVE,
  type UseVaultBackup,
} from '../../helpers/managed/useVaultBackup';
import { hasManagedApi, managedFetch } from '../../helpers/managed/api';
import { useSettings } from '../../helpers/AppSettings';
import { constructOpenURL } from '../../helpers/navigation';
import { useDriveHistory } from '../../hooks/useDriveHistory';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { useSavedDrives } from '../../hooks/useSavedDrives';

import type { JSX } from 'react';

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
 * "Restore from Cloud Vault", for a drive this device cannot open.
 *
 * Rendered on the error page, because that is where a second browser lands
 * when it is sent to a drive it has never held: "Could not open did:ad:… —
 * resource not available locally". The connect-device step makes the same
 * offer at sign-in, but not everyone arrives through sign-in — a bookmark, a
 * shared link, or a session that outlived its data all end up here instead.
 *
 * With `autoStart` it restores by itself (see the effect below); otherwise the
 * button waits for a click. Shows nothing unless the vault holds a backup of exactly this drive, so on a
 * self-hosted server or for a subject that is not a backed-up drive the page
 * is unchanged.
 */
export function VaultRestoreAction({
  subject,
  vault: given,
  autoStart = false,
}: {
  subject: string;
  /** The caller's own {@link useDriveVault}, when it needs the state too. */
  vault?: UseVaultBackup;
  /**
   * Restore as soon as this renders. Only for a caller that already knows the
   * drive is unavailable (DriveUnavailable); the generic error page must not,
   * or any error on a backed-up subject would trigger a restore.
   */
  autoStart?: boolean;
}): JSX.Element | null {
  const store = useStore();
  // A caller that passed its own vault does not need a second one.
  const own = useDriveVault(given ? null : subject);
  const vault = given ?? own;
  const canRestore = canRestoreFromVault(vault);
  const signedIn = !!store.getAgent();
  const { busy, error, restore } = vault;
  const missingDrive = !!error && error.startsWith(RESTORE_MISSING_DRIVE);

  // Someone who lands on a drive with a backup wants the drive, not a choice.
  // Once per subject: after a failure the button below offers the retry, so a
  // persistent failure cannot become a loop.
  useEffect(() => {
    if (!autoStart || !canRestore || !signedIn || busy || error) return;

    if (autoRestored.has(subject)) return;

    autoRestored.add(subject);
    void restore();
  }, [autoStart, canRestore, signedIn, busy, error, restore, subject]);

  if (!canRestore) return null;

  const failed = !busy && !!error;

  return (
    <Offer data-testid='vault-restore-offer'>
      <p>This drive has an encrypted backup in Cloud Vault.</p>
      {error && (
        <ErrorText role='alert'>
          {/ClientDb/.test(error)
            ? "This device's storage isn't responding. Close other atomic.place windows or tabs, then try again."
            : error}
        </ErrorText>
      )}
      {busy && (
        <p role='status'>
          {vault.restoreProgress !== null
            ? `Restoring this drive… ${Math.round(vault.restoreProgress * 100)}%`
            : 'Restoring this drive…'}
        </p>
      )}
      {(failed || !busy) && (
        <Button
          data-testid='vault-restore-now'
          onClick={() => void restore()}
          disabled={busy}
        >
          <FaRotateLeft /> {failed ? 'Try again' : 'Restore from Cloud Vault'}
        </Button>
      )}
      {failed && missingDrive && <ForgetDriveButton subject={subject} />}
    </Offer>
  );
}

/**
 * Tells the account service to stop listing `subject`, so the drive does not
 * return through the account catalog. `forget_only` is load-bearing: without it
 * the endpoint deletes the Cloud Vault backup. Best effort, never awaited by
 * the caller: the local forgetting stays the source of truth, and the catalog
 * refresh (30 s, focus) picks the removal up.
 */
function forgetOnAccount(subject: string): void {
  if (!hasManagedApi()) return;

  void managedFetch('/drives/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive_subject: subject, forget_only: true }),
  })
    .then(response => {
      if (!response.ok) {
        console.warn(
          `Could not remove drive from account (${response.status})`,
        );
      }
    })
    .catch(error => console.warn('Could not remove drive from account', error));
}

/**
 * Its own component so the hooks below (private drive lookup, navigation) only
 * run once the button is shown: every other unavailable drive, including a
 * second device that is still signed out, must not pay for them.
 */
function ForgetDriveButton({ subject }: { subject: string }): JSX.Element {
  const forget = useForgetDrive(subject);

  return (
    <Button subtle data-testid='vault-forget-drive' onClick={forget}>
      Remove from my drives
    </Button>
  );
}

/**
 * Forgets `subject` in this client's lists (saved drives, recently visited)
 * and opens the private drive. Leaves the backup and every resource alone.
 */
function useForgetDrive(subject: string): () => void {
  const { setDrive } = useSettings();
  const navigate = useNavigateWithTransition();
  const { privateDrive } = usePrivateDrive();
  const [savedDrives, , unsaveDrive] = useSavedDrives();
  const [, , removeFromHistory] = useDriveHistory();

  return () => {
    // One drive can be stored as `did:ad:` or `atomic:`; match any spelling.
    const key = canonicalizeScheme(subject);
    const saved = savedDrives.find(d => canonicalizeScheme(d) === key);

    if (saved) unsaveDrive(saved);

    removeFromHistory(subject);
    forgetOnAccount(subject);

    if (!privateDrive) return;

    setDrive(privateDrive);
    navigate(constructOpenURL(privateDrive));
  };
}

/** True when the vault holds a backup this device can restore. */
export function canRestoreFromVault(vault: UseVaultBackup): boolean {
  return (
    vault.status.state === 'on' && vault.status.details.confirmed_objects > 0
  );
}

const Offer = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  align-items: flex-start;
`;

const ErrorText = styled.p`
  color: ${p => p.theme.colors.alert};
  margin: 0;
`;
