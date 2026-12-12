import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import { canonicalIdentifier } from '@tomic/lib';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import type { ManagedEnrollmentSummary } from '../helpers/managed/enrollmentApi';
import {
  canRestoreVaultEnrollment,
  listVaultDrives,
  type VaultEnrollment,
} from '../helpers/managed/vault';
import {
  getManagedAccount,
  onManagedLogout,
  onManagedSessionChanged,
} from '../helpers/managed/session';
import { driveHostingState } from '../helpers/managed/driveHostingState';
import {
  isEmbeddedVaultDrive,
  onVaultChanged,
} from '../helpers/managed/vaultAutoBackup';

type Services = {
  agent: string | undefined;
  servers: ManagedEnrollmentSummary[];
  vaults: Map<string, Pick<VaultEnrollment, 'status' | 'last_backup_at'>>;
  unavailable?: boolean;
};

async function readServers(): Promise<ManagedEnrollmentSummary[]> {
  // A short-lived cache can still show the empty placement from before
  // the first upload. Opening the menu is an explicit refresh.
  const response = await managedFetch('/sync-enrollments', {
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Hosting status unavailable');

  const body = await response.json();
  const servers = Array.isArray(body) ? body : body.enrollments;

  if (!Array.isArray(servers)) throw new Error('Invalid hosting status');

  return servers;
}

/** The most recent valid receipt can be on an older alias. Display only:
 * keep the enrollment selection used for restore and writes unchanged. */
function indexVaults(rows: VaultEnrollment[]): Services['vaults'] {
  const result: Services['vaults'] = new Map();

  for (const row of rows) {
    const key = canonicalIdentifier(row.drive_subject);
    const previous = result.get(key);
    const at = row.last_backup_at;
    // The portal has reported both Unix seconds and milliseconds.
    const ms = at && at > 100_000_000_000 ? at : Number(at) * 1000;
    const valid =
      canRestoreVaultEnrollment(row) &&
      typeof at === 'number' &&
      ms > 0 &&
      ms <= 8_640_000_000_000_000;
    const time = valid ? ms : null;

    if (!previous || (time ?? 0) > (previous.last_backup_at ?? 0)) {
      result.set(key, { status: row.status, last_backup_at: time });
    }
  }

  return result;
}

async function readServices(agent: string | undefined): Promise<Services> {
  if (!(await getManagedAccount()))
    return { agent, servers: [], vaults: new Map() };

  // Each service can be reached independently. Keep the Vault timestamp
  // even when the hosting lookup fails, and vice versa.
  const [servers, vaults] = await Promise.allSettled([
    readServers(),
    listVaultDrives(),
  ]);

  const belongs = (e: { agent_subject?: string | null }) =>
    !e.agent_subject ||
    (!!agent &&
      canonicalIdentifier(e.agent_subject) === canonicalIdentifier(agent));

  return {
    agent,
    servers:
      servers.status === 'fulfilled' ? servers.value.filter(belongs) : [],
    vaults: indexVaults(
      vaults.status === 'fulfilled' ? vaults.value.filter(belongs) : [],
    ),
    unavailable: servers.status === 'rejected' || vaults.status === 'rejected',
  };
}

/** Fetch once per menu opening, never once per drive. Unknown is not Off. */
export function useDriveHostingStates(open = true) {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  const [services, setServices] = useState<Services | null>(null);
  const offered = hasManagedApi();

  useEffect(() => {
    if (!offered) return;
    let generation = 0;

    const refresh = async () => {
      if (!open) return;
      const request = generation + 1;
      generation = request;
      const next = await readServices(agent).catch(() => ({
        agent,
        servers: [],
        vaults: new Map(),
        unavailable: true,
      }));

      if (request === generation) setServices(next);
    };

    const reset = (signedOut: boolean) => {
      // Discard both the displayed receipts and any still in flight.
      generation += 1;
      setServices(signedOut ? { agent, servers: [], vaults: new Map() } : null);
    };

    const offLogout = onManagedLogout(() => reset(true));
    const offSession = onManagedSessionChanged(() => {
      reset(false);
      void refresh();
    });
    const offVault = onVaultChanged(refresh);

    void refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);

    return () => {
      generation += 1;
      offVault();
      offLogout();
      offSession();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [offered, open, agent]);

  const current = services?.agent === agent ? services : null;

  return {
    /** One drive's hosting: a dot colour, a short label and its tooltip. */
    state: (subject: string) => {
      const canonical = canonicalIdentifier(subject);
      const vault = current?.vaults.get(canonical);
      const embedded =
        isEmbeddedVaultDrive(store) && store.isLiveSyncedDrive(subject);
      const { kind, labels, hints } = driveHostingState(
        embedded || store.isUnhostedDrive(subject),
        current?.servers.find(
          e => canonicalIdentifier(e.drive_subject) === canonical,
        ),
        vault,
      );

      if (offered && (!current || current.unavailable)) {
        const unavailable = current?.unavailable;
        labels.push(unavailable ? 'Cloud unknown' : 'Checking cloud…');
        hints.push(
          unavailable
            ? 'Could not reach atomic.place to check for a cloud server or backup.'
            : 'Checking atomic.place for a cloud server or backup.',
        );
      }

      return {
        kind,
        embedded,
        label: labels.join(' · '),
        hint: hints.join(' '),
        known: !offered || (!!current && !current.unavailable),
        lastBackupAt: vault?.last_backup_at ?? undefined,
      };
    },
  };
}
