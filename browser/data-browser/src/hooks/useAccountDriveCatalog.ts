import { useEffect, useState } from 'react';
import { core, server, useStore, type Store } from '@tomic/react';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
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
  type CatalogEntry,
  type CatalogSnapshot,
} from '../helpers/managed/driveCatalog';
import {
  addDriveListChanges,
  applyDriveListChanges,
  driveListChangesKey,
  readDriveListChanges,
  RefusedError,
  settleDriveListChanges,
  tellDriveListChanges,
  type DriveListChange,
} from '../helpers/managed/driveListChanges';

const NO_CHANGES: DriveListChange[] = [];

async function post(path: string, body: string): Promise<Response> {
  const response = await managedFetch(`/drives/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  if (!response.ok) throw new RefusedError(`/drives/${path}`, response.status);

  return response;
}

/** One report per moment, however many drive lists are mounted. */
const catalogReports = shareCatalogReports(async body =>
  (await post('catalog', body)).json(),
);

const CATALOG_CHANGED = 'atomic:account-drives-changed';

/** The account's list was changed here: ask for it again now, instead of
 * showing the old one until the next refresh. */
export function refreshAccountDrives() {
  window.dispatchEvent(new Event(CATALOG_CHANGED));
}

/** One at a time, so the account hears of changes in the order they were made. */
let telling: Promise<unknown> = Promise.resolve();

/**
 * The account hears the name of a removed drive first: it refuses to mark a
 * drive it does not know, and shows the name next to Put back. `forget_only`
 * is load-bearing: without it an older service deletes the Cloud Vault backup.
 */
async function tell({ entry, removed }: DriveListChange) {
  const { drive_subject } = entry;

  if (!removed) return post('restore', JSON.stringify({ drive_subject }));

  await post('catalog', JSON.stringify([entry]));
  await post('remove', JSON.stringify({ drive_subject, forget_only: true }));
}

/** Tells the account of `agent` what changed here. Only call this once the
 * signed-in account is known to belong to it. */
function tellAccount(agent: string): Promise<unknown> {
  telling = telling.then(async () => {
    // Answers from before this do not have the changes.
    if (await tellDriveListChanges(agent, tell)) catalogReports.reset();
  });

  return telling;
}

/** Counts at once in this browser. The account hears it with the next catalog
 * refresh that reaches it, which this asks for. */
function changeList(store: Store, entries: CatalogEntry[], removed: boolean) {
  const agent = store.getAgent()?.subject;
  if (!agent || !hasManagedApi()) return;

  addDriveListChanges(agent, entries, removed);
  refreshAccountDrives();
}

/** Takes drives off this person's list, on every device. */
export async function removeFromAccountList(
  store: Store,
  subjects: string[],
): Promise<void> {
  if (!hasManagedApi()) return;

  const entries = await Promise.all(
    subjects.map(subject => catalogEntry(store, subject)),
  );
  changeList(store, entries, true);
}

/** Takes the marker of a removed drive away: it was saved, joined or put back.
 * Does nothing for a drive without one. */
export function restoreOnAccountList(store: Store, subject: string) {
  changeList(store, [{ drive_subject: subject }], false);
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
  const [changes] = useLocalStorage(driveListChangesKey(agent), NO_CHANGES);
  // Only the first lookup can leave the list empty. Background refreshes
  // keep the previous results visible without flashing a loader every 30 s.
  const [settledAgent, setSettledAgent] = useState<string>();
  const key = JSON.stringify([...new Set(local)].sort());
  useEffect(() => {
    if (!agent || !offered) return;
    let stopped = false;
    let running = false;
    let again = false;
    // What the account was told before the catalog was asked for.
    let told: DriveListChange[] = [];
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
      send: async entries => {
        await tellAccount(agent);
        told = readDriveListChanges(agent);
        const body = JSON.stringify(entries);

        return catalogReports.send(JSON.stringify([agent, body]), body);
      },
      changed: next => {
        if (!stopped) {
          setSnapshot(next);

          if (next) {
            settleDriveListChanges(agent, told, next);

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
  const current =
    snapshot && snapshot.agent === agent
      ? applyDriveListChanges(snapshot, changes)
      : null;

  return {
    loading: !!agent && !current && settledAgent !== agent && offered,
    subjects: catalogSubjects(local, current),
    entries: current?.drives ?? [],
    removed: current?.removed ?? [],
    removedDrives: current?.removed_drives ?? [],
    /** Whether `removed` is all there is to know: not while the account of
     * this person has not answered. */
    knowsRemoved:
      !!current ||
      !offered ||
      readManagedAccountBinding()?.expected_agent_subject !== agent,
    /** Whether this account can put a removed drive back. */
    canPutBack: !!current?.removed_drives,
  };
}
