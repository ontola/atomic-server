import { useEffect, useState } from 'react';
import { core, server, useStore, type Store } from '@tomic/react';
import { driveDisplayMetadata } from '../helpers/managed/driveDisplayMetadata';
import { hasManagedApi, managedFetch } from '../helpers/managed/api';
import { evaluateIdentityReconciliation } from '../helpers/managed/reconcile';
import { readManagedAccountBinding } from '../helpers/managed/binding';
import { hasManagedSession, onManagedLogout } from '../helpers/managed/session';
import {
  DriveCatalogSync,
  catalogCacheKey,
  readCatalogCache,
  catalogSubjects,
  shareCatalogReports,
  withMarkers,
  type CatalogEntry,
  type CatalogSnapshot,
} from '../helpers/managed/driveCatalog';

async function post(path: string, body: string): Promise<Response> {
  const response = await managedFetch(`/drives/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) throw new Error(`/drives/${path}: ${response.status}`);

  return response;
}

/** One report per moment, however many drive lists are mounted. */
const catalogReports = shareCatalogReports(async body =>
  (await post('catalog', body)).json(),
);

const CATALOG_CHANGED = 'atomic:account-drives-changed';
const MARKERS_CHANGED = 'atomic:account-drive-markers-changed';

type Markers = { entries: CatalogEntry[]; removed: boolean };

/** The account's list was changed here: ask for it again now, instead of
 * showing the old one until the next refresh. */
export function refreshAccountDrives() {
  window.dispatchEvent(new Event(CATALOG_CHANGED));
}

/** The account hears of changes in the order they were made. */
let telling = Promise.resolve();

/** Shows the change at once and tells the account. Best effort: without an
 * account, or when it cannot be reached, the change stays in this browser. */
function changeMarkers(
  markers: Markers,
  tell: (entry: CatalogEntry) => Promise<unknown>,
): Promise<void> {
  if (!hasManagedApi()) return Promise.resolve();

  window.dispatchEvent(new CustomEvent(MARKERS_CHANGED, { detail: markers }));
  telling = telling.then(async () => {
    if (!(await hasManagedSession().catch(() => false))) return;

    for (const entry of markers.entries) {
      await tell(entry).catch(error =>
        console.warn('Could not change the drive list of the account', error),
      );
    }

    refreshAccountDrives();
  });

  return telling;
}

/**
 * Marks drives as taken off this person's list, on every device. The account
 * hears their names first: it refuses to mark a drive it does not know, and
 * shows the name next to Put back. `forget_only` is load-bearing: without it
 * an older service deletes the Cloud Vault backup.
 */
export async function removeFromAccountList(
  store: Store,
  subjects: string[],
): Promise<void> {
  if (!hasManagedApi()) return;

  const entries = await Promise.all(
    subjects.map(subject => catalogEntry(store, subject)),
  );

  return changeMarkers({ entries, removed: true }, async entry => {
    await post('catalog', JSON.stringify([entry]));
    await post(
      'remove',
      JSON.stringify({ drive_subject: entry.drive_subject, forget_only: true }),
    );
  });
}

/** Takes the marker of a removed drive away: it was saved, joined or put back.
 * Does nothing for a drive without one. */
export function restoreOnAccountList(subject: string): Promise<void> {
  return changeMarkers(
    { entries: [{ drive_subject: subject }], removed: false },
    entry => post('restore', JSON.stringify(entry)),
  );
}

async function catalogEntry(
  store: Store,
  subject: string,
): Promise<CatalogEntry> {
  const { name, emoji } = await driveDisplayMetadata(store, subject);

  return { drive_subject: subject, drive_name: name, drive_emoji: emoji };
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
        [...new Set(subjects)].map(subject => catalogEntry(store, subject)),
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

    const mark = (event: Event) => {
      const { entries, removed } = (event as CustomEvent<Markers>).detail;
      setSnapshot(prev => prev && withMarkers(prev, entries, removed));
    };

    window.addEventListener(MARKERS_CHANGED, mark);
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
      window.removeEventListener(MARKERS_CHANGED, mark);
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
    removedDrives: current?.removed_drives ?? [],
    /** Whether this account can put a removed drive back. */
    canPutBack: !!current?.removed_drives,
  };
}
