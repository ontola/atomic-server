import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import {
  MAX_HITS_TOTAL,
  MAX_SEARCHED_DRIVES,
} from '../helpers/crossDriveSearch';

const DEBOUNCE_MS = 150;
const NONE: string[] = [];

/**
 * Searches all of `drives` for `query`: one local-index pass over every drive
 * (the index holds every drive this device has synced, and a long parent list
 * would make a hosted URL too long), plus one request to the store's server
 * for the first few drives it may host. A failing request never discards the
 * local hits.
 */
export function useOtherDriveSearch(
  query: string,
  drives: string[],
  enabled: boolean,
): string[] {
  const store = useStore();
  const [hits, setHits] = useState<string[]>(NONE);
  const drivesKey = drives.join('\n');
  const active = enabled && !!query && drives.length > 0;

  useEffect(() => {
    if (!active) {
      setHits(NONE);

      return;
    }

    let cancelled = false;

    const report = (subjects: string[]) => {
      if (!cancelled) {
        setHits(subjects);
      }
    };

    const timer = setTimeout(() => {
      const all = drivesKey.split('\n');
      const limit = MAX_HITS_TOTAL;
      let local: string[] = [];
      let hosted: string[] = [];
      const publish = () =>
        report([...new Set([...local, ...hosted])].slice(0, limit));

      const localSearch = store
        .search(query, {
          parents: all,
          include: true,
          limit,
          localOnly: true,
          onPartial: subjects => {
            local = subjects;
            publish();
          },
        })
        .then(subjects => {
          local = subjects;
          publish();
        })
        .catch(() => undefined);

      const hostedDrives = all
        .filter(drive => !store.isLocalOnlyDrive(drive))
        .slice(0, MAX_SEARCHED_DRIVES);

      const hostedSearch =
        hostedDrives.length > 0
          ? store
              .search(query, {
                parents: hostedDrives,
                include: true,
                limit,
                serverOnly: true,
              })
              .then(subjects => {
                hosted = subjects;
                publish();
              })
              .catch(() => undefined)
          : Promise.resolve();

      void Promise.all([localSearch, hostedSearch]);
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [store, query, drivesKey, active]);

  return active ? hits : NONE;
}
