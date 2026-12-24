import type { ManagedEnrollmentSummary } from './enrollmentApi';
import type { VaultEnrollment } from './vault';

/** Where a drive lives, which picks the colour of its dot. */
export type DriveHostingKind = 'server' | 'local' | 'remote' | 'problem';

/**
 * Service receipts describe copies, not this device's current connection.
 *
 * A Cloud Server already includes the encrypted backup, so a hosted drive just
 * says "Cloud server". Without one, it is "On this device" or named after the
 * server that hosts it (`host`, from `driveServerLabel`; "Remote" when it is
 * not known), followed by the state of its Cloud Vault backup when there is
 * one. Each label has a hint, one sentence on what it means, for the tag's
 * tooltip.
 */
export function driveHostingState(
  local: boolean,
  server?: Pick<ManagedEnrollmentSummary, 'status' | 'resource_count'>,
  vault?: Pick<VaultEnrollment, 'status' | 'last_backup_at'>,
  host?: string,
): { kind: DriveHostingKind; labels: string[]; hints: string[] } {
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
            'A readable copy of this drive is hosted on atomic.place, so it stays online when your devices are not. It includes an encrypted backup.',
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

  // A server's name is not translated: it is the host, shown as-is.
  const labels = [local ? 'On this device' : (host ?? 'Remote')];
  const hints = [
    local
      ? 'No server hosts this drive. It stays on your devices, and syncs between the ones you pair.'
      : host
        ? `${host} hosts this drive, and this app connects to it.`
        : 'Another server hosts this drive, and this app connects to it.',
  ];

  if (vault?.status === /* @wc-ignore */ 'active') {
    labels.push(vault.last_backup_at ? 'Vault' : 'Vault setup');
    hints.push(
      vault.last_backup_at
        ? 'Cloud Vault keeps an encrypted backup of this drive on atomic.place.'
        : 'Cloud Vault is on for this drive, but has not made its first backup yet.',
    );
  } else if (vault && vault.status !== /* @wc-ignore */ 'disabled') {
    labels.push('Vault paused');
    hints.push('Cloud Vault backups of this drive are paused.');
  }

  return { kind: local ? 'local' : 'remote', labels, hints };
}
