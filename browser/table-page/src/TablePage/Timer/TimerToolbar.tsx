import {
  JSONValue,
  Property,
  Resource,
  commits,
  core,
  useStore,
  type Collection,
} from '@tomic/react';
import { useCallback, type JSX } from 'react';
import { TimerStartBar } from '@tomic/table';
import toast from 'react-hot-toast';
import { withTableRowDefaults } from '../rowDefaults.js';

interface TimerToolbarProps {
  tableSubject: string;
  tableClass: Resource;
  collection: Collection;
  startProp: Property;
  endProp: Property;
  exclusive: boolean;
  setExclusive: (exclusive: boolean) => void;
  /** Tells the grid its member count grew — see `incrementMemberCount`. */
  onEntryCreated: () => void;
}

/**
 * Sits above the grid: name a thing and start timing it. Everything else about
 * an entry — its project, its timestamps — is edited in the table itself, so
 * this stays a single field rather than a second form.
 */
export function TimerToolbar({
  tableSubject,
  tableClass,
  collection,
  startProp,
  endProp,
  exclusive,
  setExclusive,
  onEntryCreated,
}: TimerToolbarProps): JSX.Element {
  const store = useStore();
  const handleStart = useCallback(
    (trimmed: string) => {
      void (async () => {
        // Best-effort: a failure sweeping the previously-running entries must
        // not stop the new one from starting. The sweep reads the collection,
        // which may have been invalidated under us; losing the auto-stop is a
        // far smaller problem than silently dropping the entry the user asked
        // for.
        if (exclusive) {
          try {
            const members = await collection.getAllMembers();
            const stamp = Date.now();

            for (const subject of members) {
              const row = store.getResourceLoading(subject);
              const start = row.get(startProp.subject);
              const end = row.get(endProp.subject);

              if (typeof start === 'number' && typeof end !== 'number') {
                await row.set(endProp.subject, stamp, false);
                await row.save({ localFirst: true });
              }
            }
          } catch {
            // ignored on purpose — see above
          }
        }

        const propVals: Record<string, JSONValue> = {
          [core.properties.name]: trimmed,
          // Required for the row to show up in the table's collection.
          [commits.properties.createdAt]: Date.now(),
          [startProp.subject]: Date.now(),
        };

        const row = await store.newResource({
          parent: tableSubject,
          isA: tableClass.subject,
          propVals: await withTableRowDefaults(store, tableSubject, propVals),
        });
        await row.save({ localFirst: true });
        store.notifyResourceManuallyCreated(row);
        // The grid freezes its member count at first load and renders anything
        // past it as a session draft, so a new row is invisible until the count
        // is bumped.
        onEntryCreated();
      })().catch(e => {
        // Never silent: a swallowed failure here looks exactly like "the button
        // does nothing", which is precisely how this went unnoticed before.
        console.error('Failed to start a timer entry', e);
        toast.error('Could not start the entry');
      });
    },
    [
      exclusive,
      collection,
      store,
      startProp,
      endProp,
      tableSubject,
      tableClass,
      onEntryCreated,
    ],
  );

  return (
    <TimerStartBar
      exclusive={exclusive}
      setExclusive={setExclusive}
      onStart={handleStart}
    />
  );
}
