import { StoreEvents } from '@tomic/lib';
import { useCallback, useSyncExternalStore } from 'react';
import { useStore } from './hooks.js';

/** The drive switcher's current selection, including a server's home page. */
export const useDrive = (): [string | undefined, (drive: string) => void] => {
  const store = useStore();
  const subscribe = useCallback(
    (notify: () => void) => store.on(StoreEvents.DriveChanged, notify),
    [store],
  );
  const read = () => store.getDriveSelection();
  const drive = useSyncExternalStore(subscribe, read, read);
  const set = useCallback((value: string) => store.setDrive(value), [store]);

  return [drive, set];
};
