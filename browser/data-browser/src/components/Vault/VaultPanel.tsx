import { useRef, useState } from 'react';
import { styled } from 'styled-components';
import {
  FaChartPie,
  FaChevronDown,
  FaCloudArrowDown,
  FaCloudArrowUp,
  FaFileArrowDown,
  FaFileArrowUp,
  FaRotateLeft,
  FaTrash,
} from 'react-icons/fa6';
import { Button } from '@tomic/ui/components/Button';
import type { DropdownTriggerProps } from '@tomic/ui/components/Dropdown/DropdownTrigger';
import { DIVIDER, DropdownMenu, type DropdownItem } from '../Dropdown';
import { ServiceRow, type ServiceStanding } from '../Cloud/ServiceRow';
import { UsageMeter } from '../Cloud/UsageMeter';
import { VaultStorage } from './VaultStorage';
import { VaultRestoreDialog } from './VaultRestoreDialog';
import { PRODUCT_NAME } from '../../helpers/managed/product';
import { formatBytes } from '../../helpers/formatBytes';
import {
  getVaultUsage,
  type RestoreOutcome,
  type VaultSnapshotUsage,
} from '../../helpers/managed/vault';
import type { UseVaultBackup } from '../../helpers/managed/useVaultBackup';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { formatTimeAgo } from '@tomic/resource-ui/helpers/formatTimeAgo';

/**
 * Cloud Vault for one drive, as one {@link ServiceRow}.
 *
 * Presentational: every decision lives in `useVaultBackup`, so this can be
 * dropped anywhere a drive is in view without dragging state with it.
 *
 * The copy is deliberate about which tier this is. Cloud Vault is *blind* —
 * encrypted backup we cannot read — while Cloud Server stores queryable state we
 * can. `OSS_STRATEGY.md` calls out that headlining "we can't read your data"
 * and then selling a tier that can is how a trust pitch gets lost, so the two
 * must never be described in the same words.
 */
export function VaultPanel({
  vault,
  onRestored,
  included = false,
  mergeOnly = false,
}: {
  vault: UseVaultBackup;
  /** Called after a successful restore, so the host can refresh its view. */
  onRestored?: () => void;
  /** Cloud Server is on, so the vault is part of it rather than the plan. */
  included?: boolean;
  /**
   * A native node merges the latest state: point-in-time rollback needs the
   * browser database. It also needs the click, because the automatic passes
   * only back up there (`nodeVault` has no `vaultPullPlan`).
   */
  mergeOnly?: boolean;
}) {
  const {
    status,
    busy,
    error,
    restoreProgress,
    problem: backupProblem,
  } = vault;
  const [storageOpen, setStorageOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [savingFile, setSavingFile] = useState(false);
  const [snapshots, setSnapshots] = useState<VaultSnapshotUsage[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // What Cloud Vault is: the same sentence in every state. Declared in here,
  // not at module level, so the translation extractor sees it.
  const tagline =
    'Encrypted backup of your data and files. Only you can read it.';
  const on = status.state === 'on';
  const standing: ServiceStanding | null = on
    ? included
      ? 'included'
      : 'current'
    : null;

  // What a restore could not bring back, or null when it brought back all of
  // it. A restore that skips things must never read as a clean one.
  function restoreProblem(outcome: RestoreOutcome): string | null {
    const parts = [
      outcome.objectsUnreadable > 0 &&
        plural(outcome.objectsUnreadable, [
          '# backup object could not be read',
          '# backup objects could not be read',
        ]),
      (outcome.blobs?.missing ?? 0) > 0 &&
        plural(outcome.blobs!.missing, [
          '# file is not in the backup',
          '# files are not in the backup',
        ]),
      (outcome.blobs?.unreadable ?? 0) > 0 &&
        plural(outcome.blobs!.unreadable, [
          '# file could not be read',
          '# files could not be read',
        ]),
    ].filter(Boolean);

    if (parts.length === 0) return null;

    return `Restored, but not everything: ${parts.join(', ')}. Reload the page to see what was restored.`;
  }

  async function handleRestore(snapshotId?: string) {
    setNotice(null);
    const outcome = await vault.restore(snapshotId);

    if (!outcome) return;

    const problem = restoreProblem(outcome);

    // The restore itself worked and the page has to reload to show it, which
    // would wipe the sentence about what could not be restored. Say that
    // first, and let the person reload.
    if (problem) setNotice(problem);
    else onRestored?.();
  }

  // Which snapshots exist decides what Restore asks. A control plane that does
  // not list any (older, or unreachable just now) keeps the plain restore.
  async function handleRestoreClick() {
    if (status.state !== 'on') return;

    if (mergeOnly) return handleRestore();

    const listed = await getVaultUsage(status.enrollment.drive_pseudonym)
      .then(usage => usage.snapshots ?? [])
      .catch(() => []);

    if (listed.length === 0) return handleRestore();

    setSnapshots(listed);
  }

  async function handleDownload() {
    setNotice(null);
    setSavingFile(true);
    const outcome = await vault.downloadBackup();
    setSavingFile(false);

    if (outcome === 'saved') setNotice('The backup file is saved.');

    if (outcome === 'empty') setNotice('Nothing is backed up yet.');
  }

  async function handleRepair() {
    setNotice(null);
    const outcome = await vault.repairFiles();

    if (!outcome) return;

    const parts = [
      outcome.recovered > 0 &&
        plural(outcome.recovered, ['# file recovered', '# files recovered']),
      outcome.missing > 0 &&
        plural(outcome.missing, [
          '# file could not be recovered',
          '# files could not be recovered',
        ]),
    ].filter(Boolean);

    if (parts.length > 0) setNotice(`${parts.join(', ')}.`);
  }

  async function handleFile(file: File | undefined) {
    if (!file) return;

    setNotice(null);
    const outcome = await vault.restoreFromFile(file);

    if (!outcome) return;

    const problem = restoreProblem(outcome);

    if (problem) setNotice(problem);
    else onRestored?.();
  }

  // Still settling, or cannot say. Neither is "off": an enable button when we
  // could not even ask would turn a missing session into a confusing failure
  // on click. The row holds its place and says why.
  if (status.state === 'loading' || status.state === 'unavailable') {
    return (
      <ServiceRow
        data-testid='vault-panel'
        data-vault-state={status.state}
        kind='vault'
        title='Cloud Vault'
        tagline={tagline}
        status={{
          tone: 'muted',
          text:
            status.state === 'loading' ? (
              'Checking this workspace’s backup…'
            ) : (
              <span data-testid='vault-unavailable-reason'>
                {status.reason}
              </span>
            ),
        }}
      />
    );
  }

  // Someone else's vault: say it is there and whose it is, offer nothing.
  if (status.state === 'other') {
    return (
      <ServiceRow
        data-testid='vault-panel'
        data-vault-state='other'
        kind='vault'
        title='Cloud Vault'
        tagline={tagline}
        status={{
          tone:
            status.suspended || status.lastBackupAt === null ? 'waiting' : 'ok',
          text: (
            <span data-testid='vault-managed-elsewhere'>
              {status.suspended
                ? 'Cloud Vault backups of this drive are paused.'
                : status.lastBackupAt === null
                  ? 'Another account enabled Vault. Waiting for the first backup.'
                  : status.backedUpBy
                    ? `This drive is backed up by ${status.backedUpBy}. Only that account can change it.`
                    : 'This drive is backed up by another account. Only that account can change it.'}
            </span>
          ),
        }}
      />
    );
  }

  const failed = backupProblem?.kind === 'failed' && (
    <span data-testid='vault-failed'>
      The last backup attempt failed. It will be retried automatically.
    </span>
  );

  if (status.state === 'off') {
    return (
      <ServiceRow
        data-testid='vault-panel'
        data-vault-state='off'
        kind='vault'
        title='Cloud Vault'
        tagline={tagline}
        points={[
          'Sealed on your device, so we cannot read it',
          'Restore this workspace on any device',
          'Free with an account',
        ]}
        status={
          error
            ? { tone: 'error', text: <ErrorText>{error}</ErrorText> }
            : failed
              ? { tone: 'error', text: failed }
              : null
        }
        actions={
          <Button
            data-testid='vault-enable'
            onClick={vault.enable}
            disabled={busy}
          >
            {busy ? 'Turning on…' : 'Turn on Cloud Vault'}
          </Button>
        }
      />
    );
  }

  const { enrollment, details } = status;
  const suspended = enrollment.status !== 'active';

  // The status line is the state: when it last went up. How much is stored
  // is the meter line, in the same place as Cloud Server's.
  const summaryText =
    details.confirmed_objects === 0
      ? `Nothing backed up to ${PRODUCT_NAME} yet`
      : enrollment.last_backup_at
        ? `Backed up ${formatTimeAgo(new Date(enrollment.last_backup_at * 1000)) ?? 'just now'}`
        : `Backed up to ${PRODUCT_NAME}`;
  // The object count is an attribute as well as prose: a test asserting that a
  // second backup stored something should read the number, not parse a sentence.
  const summary = (
    <span
      data-testid='vault-summary'
      data-vault-objects={details.confirmed_objects}
      data-vault-bytes={enrollment.used_bytes}
    >
      {summaryText}
    </span>
  );
  const objects = plural(details.confirmed_objects, ['# object', '# objects']);

  // Included in Cloud Server, the vault's allowance is part of that plan, whose
  // own meter carries the limit. Quoting it here reads as the vault's limit.
  // Close to full it comes back, so a near-full vault is never hidden.
  // The vault is on and this drive does not fit in it. Said in the place of
  // "Backed up …", which would be false, or true of an older copy only.
  const tooLarge =
    backupProblem?.kind === 'too-large'
      ? backupProblem.nothingStored
        ? `This drive is not backed up. It needs ${formatBytes(backupProblem.bytes)}, and Cloud Vault stores at most ${formatBytes(backupProblem.limitBytes)} in one backup.`
        : `New changes are not being backed up. They need ${formatBytes(backupProblem.bytes)}, and Cloud Vault stores at most ${formatBytes(backupProblem.limitBytes)} in one backup.`
      : null;

  const quota = enrollment.quota_bytes > 0 ? enrollment.quota_bytes : null;
  const nearlyFull = quota !== null && enrollment.used_bytes >= quota * 0.9;
  const showQuota = !included || nearlyFull;
  const empty = details.confirmed_objects === 0;

  // Only "Back up now" is a button of its own. The rest is rarely needed, and
  // each label says what happens to the drive, the backup or the file.
  const options: DropdownItem[] = [
    mergeOnly
      ? {
          id: 'vault-restore',
          label: 'Get changes from the backup',
          helper:
            'Adds what your other devices backed up and this device does not have yet. What they deleted is deleted here too.',
          icon: <FaCloudArrowDown />,
          onClick: () => void handleRestoreClick(),
          disabled: busy || empty,
        }
      : {
          id: 'vault-restore',
          label: 'Restore an earlier version…',
          helper: 'Puts this drive back to how it was at an earlier moment.',
          icon: <FaRotateLeft />,
          onClick: () => void handleRestoreClick(),
          disabled: busy || empty,
        },
    {
      id: 'vault-download',
      label: 'Save backup as a file…',
      helper:
        'Saves one encrypted file on this device, as an extra copy. Only you can open it.',
      icon: <FaFileArrowDown />,
      onClick: () => void handleDownload(),
      disabled: busy || empty,
    },
    {
      id: 'vault-restore-file',
      label: 'Restore from a backup file…',
      helper: 'Brings back what is in a backup file you saved earlier.',
      icon: <FaFileArrowUp />,
      onClick: () => fileInput.current?.click(),
      disabled: busy,
    },
    {
      id: 'vault-manage-storage',
      label: 'Manage storage…',
      helper: 'Shows what uses space in the backup, and frees it.',
      icon: <FaChartPie />,
      onClick: () => setStorageOpen(true),
      disabled: busy,
    },
    DIVIDER,
    {
      id: 'vault-disable',
      label: 'Turn off and delete backups…',
      icon: <FaTrash />,
      danger: true,
      onClick: () => {
        if (
          window.confirm(
            'Turn off Cloud Vault and permanently delete all cloud backups of this drive? You will lose access to these backups immediately. This cannot be undone.',
          )
        ) {
          void vault.disable();
        }
      },
      disabled: busy,
    },
  ];

  return (
    <>
      <ServiceRow
        data-testid='vault-panel'
        data-vault-state={suspended ? 'suspended' : 'on'}
        kind='vault'
        title='Cloud Vault'
        standing={standing}
        tagline={tagline}
        status={
          error
            ? { tone: 'error', text: <ErrorText>{error}</ErrorText> }
            : restoreProgress !== null
              ? {
                  tone: 'busy',
                  text: (
                    <span data-testid='vault-restore-progress'>
                      {savingFile
                        ? 'Saving the backup file…'
                        : mergeOnly
                          ? 'Getting changes…'
                          : 'Restoring…'}{' '}
                      {Math.round(restoreProgress * 100)}%
                    </span>
                  ),
                }
              : suspended
                ? {
                    tone: 'error',
                    text: (
                      <span data-testid='vault-suspended'>
                        Backups are paused. You can still restore what is
                        already stored.
                      </span>
                    ),
                  }
                : tooLarge
                  ? {
                      tone: 'error',
                      text: (
                        <span
                          data-testid='vault-too-large'
                          data-vault-objects={details.confirmed_objects}
                        >
                          {tooLarge}
                        </span>
                      ),
                    }
                  : failed
                    ? { tone: 'error', text: failed }
                    : {
                        tone: details.confirmed_objects ? 'ok' : 'waiting',
                        text: summary,
                      }
        }
        details={
          <>
            {/* A failure does not take away what is stored already. */}
            {(error || (failed && !suspended)) && (
              <IncludedNote>{summary}</IncludedNote>
            )}
            <UsageMeter
              data-testid='vault-usage'
              usedBytes={enrollment.used_bytes}
              quotaBytes={showQuota ? quota : null}
              backedUp
              facts={[objects]}
            />
            <IncludedNote data-testid='vault-files-note'>
              Files are included. They are encrypted on this device like
              everything else, and count toward this backup's Cloud Vault
              storage.
            </IncludedNote>
            {!showQuota && (
              <IncludedNote data-testid='vault-included-note'>
                This backup is part of your Cloud Server plan.
              </IncludedNote>
            )}
            {vault.missingFiles > 0 && (
              <MissingFiles data-testid='vault-missing-files'>
                {plural(vault.missingFiles, [
                  'The contents of # file are missing on this device.',
                  'The contents of # files are missing on this device.',
                ])}
                <Button
                  data-testid='vault-repair-files'
                  subtle
                  onClick={() => void handleRepair()}
                  disabled={busy}
                >
                  Recover from Cloud Vault
                </Button>
              </MissingFiles>
            )}
            {notice && (
              <IncludedNote data-testid='vault-notice'>{notice}</IncludedNote>
            )}
            {snapshots && (
              <VaultRestoreDialog
                snapshots={snapshots}
                onRestore={id => void handleRestore(id)}
                onClose={() => setSnapshots(null)}
              />
            )}
            {storageOpen && (
              <VaultStorage
                drivePseudonym={enrollment.drive_pseudonym}
                onChanged={() => void vault.refresh()}
                onClose={() => setStorageOpen(false)}
                busy={busy}
                suspended={suspended}
                onCompact={vault.compact}
              />
            )}
          </>
        }
        actions={
          <>
            <Button
              data-testid='vault-backup-now'
              onClick={vault.backupNow}
              disabled={busy || suspended}
            >
              <FaCloudArrowUp />{' '}
              <span>{busy ? 'Working…' : 'Back up now'}</span>
            </Button>
            <DropdownMenu
              items={options}
              Trigger={MoreOptionsTrigger}
              searchable={false}
            />
            <HiddenInput
              ref={fileInput}
              data-testid='vault-file-input'
              type='file'
              accept='.atomic-vault'
              aria-label='Backup file'
              tabIndex={-1}
              onChange={e => {
                const file = e.target.files?.[0];

                // Cleared so picking the same file again still fires.
                e.target.value = '';
                void handleFile(file);
              }}
            />
          </>
        }
      />
    </>
  );
}

function MoreOptionsTrigger({
  onClick,
  menuId,
  isActive,
  ref,
  id,
}: DropdownTriggerProps) {
  return (
    <Button
      subtle
      id={id}
      ref={ref}
      data-testid='vault-more-options'
      aria-controls={menuId}
      aria-expanded={isActive}
      aria-haspopup='menu'
      onClick={onClick}
    >
      <span>More options</span> <FaChevronDown />
    </Button>
  );
}

const HiddenInput = styled.input`
  display: none;
`;

const IncludedNote = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-size: 0.85em;
`;

const MissingFiles = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: ${p => p.theme.size(2)};
  font-size: 0.85em;
`;

function ErrorText({ children }: { children: string }) {
  return <span data-testid='vault-error'>{children}</span>;
}
