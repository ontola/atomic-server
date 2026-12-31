import { useEffect } from 'react';
import { useStore } from '@tomic/react';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { useServerConnected } from '@tomic/resource-ui/hooks/useServerConnected';
import { useSettings } from '../helpers/AppSettings';
import type { useAllDrives } from './useAllDrives';
import { useStableSubjects } from './useStableSubjects';

/**
 * Puts back, once per person in this browser, the drives that an earlier
 * version hid from their list by making the private drive again. Waits until
 * it is known which drives the person took off the list. See
 * `Store.repairHome`.
 */
export function useRepairHome({
  drives,
  offList,
  loading,
}: Pick<ReturnType<typeof useAllDrives>, 'drives' | 'offList' | 'loading'>) {
  const store = useStore();
  const { agent } = useSettings();
  const connected = useServerConnected();
  const [done, setDone] = useLocalStorage(
    `homeRepaired:${agent?.subject}`,
    false,
  );
  // The private drive can arrive later: then the drives change.
  const listed = useStableSubjects(drives);
  const removed = useStableSubjects(offList ?? []);
  const ready = !!agent && !loading && !!offList && !done;

  useEffect(() => {
    if (!ready) return;
    let stopped = false;

    store
      .repairHome(removed)
      .then(finished => {
        if (finished && !stopped) setDone(true);
      })
      // The next visit tries again.
      .catch(e => console.warn('Could not check the list of drives', e));

    return () => {
      stopped = true;
    };
  }, [store, ready, connected, listed, removed, setDone]);
}
