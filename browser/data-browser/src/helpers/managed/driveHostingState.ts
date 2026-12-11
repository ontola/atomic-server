import type { ManagedEnrollmentSummary } from './enrollmentApi';
import type { VaultEnrollment } from './vault';

/** Where a drive lives, which picks the colour of its dot. */
export type DriveHostingKind = 'server' | 'local' | 'remote' | 'problem';

export interface DriveHosting {
  kind: DriveHostingKind;
  labels: string[];
}

/**
 * Service receipts describe copies, not this device's current connection.
 *
 * A Cloud Server already includes the encrypted backup, so a hosted drive just
 * says "Cloud server". Without one, the drive is Local or Remote, followed by
 * the state of its Cloud Vault backup when there is one.
 */
export function driveHostingState(
  local: boolean,
  server?: Pick<ManagedEnrollmentSummary, 'status' | 'resource_count'>,
  vault?: Pick<VaultEnrollment, 'status' | 'last_backup_at'>,
): DriveHosting {
  switch (server?.status) {
    case /* @wc-ignore */ 'Active':
      return (server.resource_count ?? 0) > 0
        ? { kind: 'server', labels: ['Cloud server'] }
        : { kind: 'server', labels: ['Cloud server setup'] };
    case /* @wc-ignore */ 'Pending':
      return { kind: 'server', labels: ['Cloud server setup'] };
    case /* @wc-ignore */ 'Suspended':
      return { kind: 'problem', labels: ['Cloud server paused'] };
    case /* @wc-ignore */ 'Error':
      return { kind: 'problem', labels: ['Cloud server error'] };
    case undefined:
    case /* @wc-ignore */ 'Disabled':
      break;
    default:
      return { kind: 'problem', labels: ['Cloud server unknown'] };
  }

  const labels = [local ? 'Local' : 'Remote'];

  if (vault?.status === /* @wc-ignore */ 'active') {
    labels.push(vault.last_backup_at ? 'Vault' : 'Vault setup');
  } else if (vault && vault.status !== /* @wc-ignore */ 'disabled') {
    labels.push('Vault paused');
  }

  return { kind: local ? 'local' : 'remote', labels };
}
