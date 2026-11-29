import { useEffect, useState } from 'react';
import { useStore } from '@tomic/react';
import {
  MAX_HITS_PER_DRIVE,
  type DriveHits,
} from '../helpers/crossDriveSearch';

const DEBOUNCE_MS = 150;

/**
 * Searches `drives` for `query`, one search per drive: drives can live on
 * different servers, so one request with several parents would not work.
 * `store.search` asks the local index (which holds every drive this device
 * has synced) and the store's server. A drive whose server cannot answer
 * keeps the local hits it already reported; it never fails the others.
 */
export function useOtherDriveSearch(
  query: string,
  drives: string[],
  enabled: boolean,
): DriveHits[] {
  const store = useStore();
  const [hits, setHits] = useState<Record<string, string[]>>({});
  const drivesKey = drives.join('\n');
  const active = enabled && !!query;

  useEffect(() => {
    if (!active) {
      setHits({});

      return;
    }

    let cancelled = false;
    const timer = setTimeout(() => {
      for (const drive of drivesKey.split('\n').filter(Boolean)) {
        const report = (subjects: string[]) => {
          if (!cancelled) {
            setHits(prev => ({ ...prev, [drive]: subjects }));
          }
        };

        store
          .search(query, {
            parents: drive,
            include: true,
            limit: MAX_HITS_PER_DRIVE,
            onPartial: report,
          })
          .then(report)
          .catch(() => undefined);
      }
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [store, query, drivesKey, active]);

  return active
    ? drives.map(drive => ({ drive, subjects: hits[drive] ?? [] }))
    : [];
}
