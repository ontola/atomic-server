import { useEffect, useMemo, useState } from 'react';
import { useStore } from '@tomic/react';
import {
  MAX_HITS_TOTAL,
  MAX_SEARCHED_DRIVES,
} from '../helpers/crossDriveSearch';

const DEBOUNCE_MS = 30;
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
) {
  const store = useStore();
  const drivesKey = drives.join('\n');
  const active = enabled && !!query && drives.length > 0;
  const request = useMemo(
    () => ({ query, drivesKey, active }),
    [query, drivesKey, active],
  );
  const [response, setResponse] = useState<{
    request: typeof request;
    hits: string[];
    loading: boolean;
  }>();

  useEffect(() => {
    if (!active) return;

    let cancelled = false;

    const timer = setTimeout(() => {
      const all = drivesKey.split('\n');
      const limit = MAX_HITS_TOTAL;
      let local: string[] = [];
      let hosted: string[] = [];

      const publish = (loading = true) => {
        if (!cancelled)
          setResponse({
            request,
            hits: [...new Set([...local, ...hosted])].slice(0, limit),
            loading,
          });
      };

      const localSearch = store
        .search(query, {
          parents: all,
          include: true,
          limit,
          localOnly: true,
        })
        .then(subjects => {
          local = subjects;
          publish();
        })
        .catch(() => undefined);

      const hostedDrives = all
        .filter(drive => !store.isUnhostedDrive(drive))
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

      void Promise.all([localSearch, hostedSearch]).then(() => publish(false));
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [store, query, drivesKey, active, request]);

  return active && response?.request === request
    ? response
    : { hits: NONE, loading: active };
}
