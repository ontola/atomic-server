import { Client, StoreEvents } from '@tomic/lib';
import { useCallback, useSyncExternalStore } from 'react';
import { useStore } from './hooks.js';

/** Read the active server URL and validate changes before applying them. */
export const useServerURL = (): [string, (serverUrl: string) => void] => {
  const store = useStore();
  const subscribe = useCallback(
    (notify: () => void) => store.on(StoreEvents.ServerURLChanged, notify),
    [store],
  );
  const read = () => store.getServerUrl();
  const serverUrl = useSyncExternalStore(subscribe, read, read);

  const set = useCallback(
    (value: string) => {
      if (!value) {
        return;
      }

      let newValue = store.getServerUrl() || window.location.origin;

      if (Client.isValidSubject(value)) {
        newValue = value;
      } else {
        store.notifyError(new Error(`Invalid Server URL: ${value}`));
      }

      store.setServerUrl(newValue);
    },
    [store],
  );

  return [serverUrl, set];
};
