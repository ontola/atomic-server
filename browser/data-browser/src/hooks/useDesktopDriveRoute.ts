import { useSyncExternalStore } from 'react';
import { useStore } from '@tomic/react';
import {
  desktopDriveRoute,
  subscribeDesktopDrives,
} from '../helpers/managed/desktopDrive';

/** Keep a cached local miss out of the recovery UI while checking a host. */
export function useDesktopDriveRoute(drive: string) {
  const store = useStore();

  return useSyncExternalStore(
    listener => subscribeDesktopDrives(store, listener),
    () => {
      const route = desktopDriveRoute(store, drive);
      if (route?.pending) return 'checking';
      if (route?.origin) return 'remote';

      return 'default';
    },
  );
}
