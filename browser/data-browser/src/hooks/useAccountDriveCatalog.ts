import { useEffect, useState } from 'react';
import { core, server, useStore } from '@tomic/react';
import { driveDisplayMetadata } from '../helpers/managed/driveDisplayMetadata';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import { evaluateIdentityReconciliation } from '../helpers/managed/reconcile';
import { readManagedAccountBinding } from '../helpers/managed/binding';
import { onManagedLogout } from '../helpers/managed/session';
import {
  DriveCatalogSync,
  catalogCacheKey,
  readCatalogCache,
  catalogSubjects,
  shareCatalogReports,
  type CatalogSnapshot,
} from '../helpers/managed/driveCatalog';

/** One report per moment, however many drive lists are mounted. */
const catalogReports = shareCatalogReports(async body => {
  const response = await managedFetch('/drives/catalog', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) throw new Error('Could not refresh account drives');

  return response.json();
});

const CATALOG_CHANGED = 'atomic:account-drives-changed';

/** The account's list was changed here: ask for it again now, instead of
 * showing the old one until the next refresh. */
export function refreshAccountDrives() {
  window.dispatchEvent(new Event(CATALOG_CHANGED));
}

/** Reconcile account membership separately from the user's favorite pointers. */
export function useAccountDriveCatalog(local: string[]) {
  const store = useStore();
  const agent = store.getAgent()?.subject;
  const offered = hasManagedApi();
  const [snapshot, setSnapshot] = useState<CatalogSnapshot | null>(null);
  // Only the first lookup can leave the list empty. Background refreshes
  // keep the previous results visible without flashing a loader every 30 s.
  const [settledAgent, setSettledAgent] = useState<string>();
  const key = JSON.stringify([...new Set(local)].sort());
  useEffect(() => {
    if (!agent || !offered) return;
    let stopped = false;
    let running = false;
    let again = false;
    const sync = new DriveCatalogSync({
      identity: async () => {
        const result = await evaluateIdentityReconciliation(agent);

        return !stopped &&
          store.getAgent()?.subject === agent &&
          result.ok &&
          result.managedAccount
          ? { agent, email: result.managedAccount.email }
          : null;
      },
      send: entries => {
        const body = JSON.stringify(entries);

        return catalogReports.send(JSON.stringify([agent, body]), body);
      },
      changed: next => {
        if (!stopped) {
          setSnapshot(next);

          if (next) {
            try {
              localStorage.setItem(catalogCacheKey(next), JSON.stringify(next));
            } catch {
              /* Memory still retains the list. */
            }
          }
        }
      },
    });

    const binding = readManagedAccountBinding();

    if (binding?.expected_agent_subject === agent) {
      const cached = readCatalogCache(
        { agent, email: binding.owner_email },
        localStorage,
      );

      if (cached) {
        sync.snapshot = cached;
        setSnapshot(cached);
      }
    }

    const lookup = async () => {
      const subjects: string[] = JSON.parse(key);

      // Include newly created owned drives even before they are bookmarked.
      for (const resource of store.resources.values()) {
        if (
          resource.get(core.properties.parent) === agent &&
          resource.hasClasses(server.classes.drive)
        )
          subjects.push(resource.subject);
      }

      const entries = await Promise.all(
        [...new Set(subjects)].map(async subject => {
          const metadata = await driveDisplayMetadata(store, subject);

          return {
            drive_subject: subject,
            drive_name: metadata.name,
            drive_emoji: metadata.emoji,
          };
        }),
      );
      await sync.refresh(entries);
    };

    const refresh = async () => {
      if (running) return;
      running = true;
      // Keep the last successful list on failure. Reconnect/focus retries.
      await lookup().catch(() => undefined);
      running = false;
      if (stopped) return;
      setSettledAgent(agent);
      // The answer that just came in was already on its way.
      if (again) refreshNow();
    };

    void refresh();
    const interval = window.setInterval(refresh, 30000);

    // Focus and reconnect must ask the server again, not reuse the last answer.
    const refreshNow = () => {
      again = running;
      catalogReports.expire();
      void refresh();
    };

    window.addEventListener('focus', refreshNow);
    window.addEventListener('online', refreshNow);
    window.addEventListener(CATALOG_CHANGED, refreshNow);
    const logout = onManagedLogout(() => {
      catalogReports.reset();

      if (sync.snapshot) {
        try {
          localStorage.removeItem(catalogCacheKey(sync.snapshot));
        } catch {
          /* The visible list is cleared regardless. */
        }
      }

      sync.reset();
    });

    return () => {
      stopped = true;
      sync.reset();
      logout();
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshNow);
      window.removeEventListener('online', refreshNow);
      window.removeEventListener(CATALOG_CHANGED, refreshNow);
    };
  }, [store, agent, key, offered]);
  const current = snapshot?.agent === agent ? snapshot : null;

  return {
    loading: !!agent && !current && settledAgent !== agent && offered,
    subjects: catalogSubjects(local, current),
    entries: current?.drives ?? [],
    removed: current?.removed ?? [],
  };
}
