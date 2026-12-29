import { useCallback, useEffect, useRef, useState } from 'react';
import { useServerURL, useStore } from '@tomic/react';
import { getLocalServerOrigin, isRunningInTauri } from '../helpers/tauri';
import { canonicalizeScheme } from '@tomic/lib';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import type { ManagedEnrollmentSummary } from '../helpers/managed/enrollmentApi';
import {
  findVaultEnrollment,
  listVaultDrives,
  type VaultEnrollment,
} from '../helpers/managed/vault';
import { getManagedAccount } from '../helpers/managed/session';
import { rememberDesktopHosting } from '../helpers/managed/desktopDrive';
import { driveHostingState } from '../helpers/managed/driveHostingState';
import { driveServerLabel } from '../helpers/serverUrl';
import { knownServerName } from '../helpers/managedServer';

type Services = {
  agent: string | undefined;
  servers?: ManagedEnrollmentSummary[];
  vaults?: VaultEnrollment[];
};

/** Fetch once per menu opening, never once per drive. Unknown is not Off. */
export function useDriveHostingStates() {
  const store = useStore();
  const [origin] = useServerURL();
  const agent = store.getAgent()?.subject;
  const active = store.getDrive();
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

      const [servers, vaults] = await Promise.all([
        // Opening the menu is an explicit refresh. A short metadata cache
        // can still hold the empty placement from before the first upload.
        managedFetch('/sync-enrollments', { cache: 'no-store' })
          .then(async response => {
            if (!response.ok) throw new Error('Hosting status unavailable');
            const body = await response.json();
            const list = Array.isArray(body) ? body : body.enrollments;

            if (!Array.isArray(list)) throw new Error('Invalid hosting status');
            // Routing must not wait for the encrypted backup list.
            if (request === generation.current)
              rememberDesktopHosting(store, agent, list);

            return list;
          })
          .catch(() => undefined),
        listVaultDrives().catch(() => undefined),
      ]);

      if (request !== generation.current) return;

      setServices({ servers, vaults, agent });
      setUnavailable(false);
    } catch {
      if (request !== generation.current) return;

      setServices(null);
      setUnavailable(true);
    }
  }, [offered, agent, store]);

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
    /** One drive's hosting: a dot colour, a short label and its tooltip. */
    state: (subject: string) => {
      const canonical = canonicalizeScheme(subject);
      const here = !!store.resources
        .get(store.normalizeSubject(subject))
        ?.isReady();
      const readsLocally = store.readsLocally(subject);
      // A drive someone shared with you is routed to the server you use
      // without being remembered as its host. When its root was read from
      // that server, that server hosts it (#3371).
      const server =
        store.getKnownDriveServer(subject) ??
        (here && !readsLocally ? store.getServerUrl(subject) : undefined);
      const embedded =
        isRunningInTauri() &&
        (server ??
          (active && canonicalizeScheme(active) === canonical
            ? origin
            : undefined)) === getLocalServerOrigin();
      const { kind, labels, hints } = driveHostingState(
        store.isUnhostedDrive(subject) ||
          embedded ||
          // Only a drive that is here: one that is still to come from another
          // device is not on this one.
          (readsLocally && here && 'unsettled'),
        current?.servers?.find(
          e => canonicalizeScheme(e.drive_subject) === canonical,
        ),
        findVaultEnrollment(current?.vaults ?? [], subject),
        driveServerLabel(
          subject,
          server,
          server ? knownServerName(server) : undefined,
        ),
      );

      if (current && !current.servers) {
        labels.push('Cloud server unknown');
        hints.push('Could not check cloud hosting for this drive.');
      }

      if (current && !current.vaults) {
        labels.push('Vault unknown');
        hints.push('Could not check the encrypted backup for this drive.');
      }

      if (offered && !current) {
        labels.push(unavailable ? 'Cloud unknown' : 'Checking cloud…');
        hints.push(
          unavailable
            ? 'Could not reach atomic.place to check for a cloud server or backup.'
            : 'Checking atomic.place for a cloud server or backup.',
        );
      }

      return {
        kind,
        label: labels.join(' · '),
        hint: hints.join(' '),
        known: !offered || (!!current?.servers && !!current.vaults),
      };
    },
  };
}
