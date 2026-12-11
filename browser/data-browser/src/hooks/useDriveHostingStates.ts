import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '@tomic/react';
import { canonicalizeScheme } from '@tomic/lib';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import type { ManagedEnrollmentSummary } from '../helpers/managed/enrollmentApi';
import {
  findVaultEnrollment,
  listVaultDrives,
  type VaultEnrollment,
} from '../helpers/managed/vault';
import { getManagedAccount } from '../helpers/managed/session';
import {
  driveHostingState,
  type DriveHostingKind,
} from '../helpers/managed/driveHostingState';

type Services = {
  agent: string | undefined;
  servers: ManagedEnrollmentSummary[];
  vaults: VaultEnrollment[];
};

/** Fetch once per menu opening, never once per drive. Unknown is not Off. */
export function useDriveHostingStates() {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  const [services, setServices] = useState<Services | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  const offered = hasManagedApi();
  const refresh = useCallback(async () => {
    if (!offered) return;

    const request = ++generation.current;

    try {
      if (!(await getManagedAccount())) {
        if (request !== generation.current) return;
        setServices({ servers: [], vaults: [], agent });
        setUnavailable(false);

        return;
      }

      const [response, vaults] = await Promise.all([
        // Opening the menu is an explicit refresh. A short metadata cache
        // can still hold the empty placement from before the first upload.
        managedFetch('/sync-enrollments', { cache: 'no-store' }),
        listVaultDrives(),
      ]);

      if (!response.ok) throw new Error('Hosting status unavailable');

      const body = await response.json();
      const servers = Array.isArray(body) ? body : body.enrollments;

      if (!Array.isArray(servers)) throw new Error('Invalid hosting status');
      if (request !== generation.current) return;

      setServices({ servers, vaults, agent });
      setUnavailable(false);
    } catch {
      if (request !== generation.current) return;

      setServices(null);
      setUnavailable(true);
    }
  }, [offered, agent]);

  useEffect(() => {
    void refresh();
    window.addEventListener('focus', refresh);

    return () => {
      generation.current++;
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, agent]);

  const current = services?.agent === agent ? services : null;

  return {
    refresh,
    /** One drive's hosting: a dot colour and a short label. */
    state: (subject: string): { kind: DriveHostingKind; label: string } => {
      const canonical = canonicalizeScheme(subject);
      const { kind, labels } = driveHostingState(
        store.isUnhostedDrive(subject),
        current?.servers.find(
          e => canonicalizeScheme(e.drive_subject) === canonical,
        ),
        findVaultEnrollment(current?.vaults ?? [], subject),
      );

      if (offered && !current)
        labels.push(unavailable ? 'Cloud unknown' : 'Checking cloud…');

      return { kind, label: labels.join(' · ') };
    },
  };
}
