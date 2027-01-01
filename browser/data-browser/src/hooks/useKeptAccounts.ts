// @wc-ignore-file
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useStore } from '@tomic/react';
import {
  addAccount,
  listKeptAccounts,
  SignInNeededError,
  switchAccount,
} from '../helpers/accountSwitch';
import {
  onKeptAccountsChanged,
  type PreviousIdentity,
} from '../helpers/agentStorage';

/** Where the switch in this tab is at. Shared, so a switch that fails in the
 * sidebar menu is explained in the settings list. */
interface Progress {
  busy: boolean;
  failed?: 'sign-in-needed' | 'other';
}

let progress: Progress = { busy: false };
const listeners = new Set<() => void>();

function setProgress(next: Progress) {
  progress = next;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => void listeners.delete(listener);
}

/** Resolves false when it failed; the page is on its way out otherwise. */
async function leaveWith(leave: () => Promise<void>): Promise<boolean> {
  if (progress.busy) return true;
  setProgress({ busy: true });

  try {
    await leave();

    return true;
  } catch (e) {
    console.error('[account] still in the same account:', e);
    setProgress({
      busy: false,
      failed: e instanceof SignInNeededError ? 'sign-in-needed' : 'other',
    });

    return false;
  }
}

/** The other accounts kept on this device, and going to one of them. */
export function useKeptAccounts() {
  const store = useStore();
  const [accounts, setAccounts] = useState<PreviousIdentity[]>([]);
  const { busy, failed } = useSyncExternalStore(subscribe, () => progress);

  useEffect(() => {
    let cancelled = false;

    const load = () =>
      void listKeptAccounts()
        .then(list => !cancelled && setAccounts(list))
        .catch(e => console.warn('[account] cannot list the accounts:', e));

    load();
    const off = onKeptAccountsChanged(load);

    return () => {
      cancelled = true;
      off();
    };
  }, []);

  const switchTo = useCallback(
    (subject: string) => leaveWith(() => switchAccount(store, subject)),
    [store],
  );
  const add = useCallback(() => leaveWith(() => addAccount(store)), [store]);

  return { accounts, busy, failed, switchTo, add };
}
