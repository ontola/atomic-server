import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import { MAX_HITS_TOTAL } from '../helpers/crossDriveSearch';

const DEBOUNCE_MS = 150;
const NONE: string[] = [];

/**
 * Searches all of `drives` for `query` with one `store.search`: one pass over
 * the local index (which holds every drive this device has synced) and one
 * request to the store's server, which answers for the drives it hosts. When
 * the server cannot answer, the local hits already reported stay.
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
      store
        .search(query, {
          parents: drivesKey.split('\n'),
          include: true,
          limit: MAX_HITS_TOTAL,
          onPartial: report,
        })
        .then(report)
        .catch(() => undefined);
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [store, query, drivesKey, active]);

  return active ? hits : NONE;
}
