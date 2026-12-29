import type { ManagedEnrollmentSummary } from './enrollmentApi';
import type { VaultEnrollment } from './vault';

/** Where a drive lives, which picks the colour of its dot. */
export type DriveHostingKind = 'server' | 'local' | 'remote' | 'problem';

/**
 * A server placement and an encrypted backup have independent receipts.
 * `local` is `'unsettled'` for a drive that is on this device while no server
 * is known for it: it can still have one.
 */
export function driveHostingState(
  local: boolean | 'unsettled',
  server?: Pick<ManagedEnrollmentSummary, 'status' | 'resource_count'>,
  vault?: Pick<VaultEnrollment, 'status' | 'last_backup_at'>,
  host?: string,
): { kind: DriveHostingKind; labels: string[]; hints: string[] } {
  const state = drivePlacement(local, server, host);
  const { labels, hints } = state;

  if (vault?.status === /* @wc-ignore */ 'active') {
    labels.push(
      typeof vault.last_backup_at === 'number' ? 'Vault' : 'Vault setup',
    );
    hints.push(
      typeof vault.last_backup_at === 'number'
        ? 'Cloud Vault keeps an encrypted backup of this drive on atomic.place.'
        : 'Cloud Vault is on for this drive, but has not made its first backup yet.',
    );
  } else if (vault && vault.status !== /* @wc-ignore */ 'disabled') {
    labels.push('Vault paused');
    hints.push('Cloud Vault backups of this drive are paused.');
  }

  return state;
}

function drivePlacement(
  local: boolean | 'unsettled',
  server?: Pick<ManagedEnrollmentSummary, 'status' | 'resource_count'>,
  host?: string,
) {
  const only = (kind: DriveHostingKind, label: string, hint: string) => ({
    kind,
    labels: [label],
    hints: [hint],
  });
  const setup = () =>
    only(
      'server',
      'Cloud server setup',
      'A cloud server on atomic.place is being set up for this drive. It counts as hosted once the first data has arrived.',
    );

  switch (server?.status) {
    case /* @wc-ignore */ 'Active':
      return (server.resource_count ?? 0) > 0
        ? only(
            'server',
            'Cloud server',
            'A readable copy of this drive is hosted on atomic.place, so it stays online when your devices are not.',
          )
        : setup();
    case /* @wc-ignore */ 'Pending':
      return setup();
    case /* @wc-ignore */ 'Suspended':
      return only(
        'problem',
        'Cloud server paused',
        'The cloud server for this drive on atomic.place is paused and does not take new changes.',
      );
    case /* @wc-ignore */ 'Error':
      return only(
        'problem',
        'Cloud server error',
        'The cloud server for this drive on atomic.place reports an error.',
      );
    case undefined:
    case /* @wc-ignore */ 'Disabled':
      break;
    default:
      return only(
        'problem',
        'Cloud server unknown',
        'The cloud server for this drive on atomic.place reports a state this app does not know.',
      );
  }

  if (local)
    return only(
      'local',
      'On this device',
      local === /* @wc-ignore */ 'unsettled'
        ? 'This drive is on this device. This app knows no server for it.'
        : 'This drive stays on your devices. You can pair devices to sync it.',
    );

  return host
    ? only(
        'remote',
        host,
        `${host} hosts this drive, and this app connects to it.`,
      )
    : only(
        'remote',
        'Server not found yet',
        'This app has not found the server of this drive yet. Open the drive to look for it.',
      );
}
