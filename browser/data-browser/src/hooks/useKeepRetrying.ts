import { useEffect, useState } from 'react';
import { StoreEvents, useStore, type Store } from '@tomic/react';
import { resumePeerLinks } from '../helpers/browserPeerSync';

/** The gaps between two attempts. The last one repeats. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

/** A first failure is often over at once, so ask again before showing it. */
const FIRST_RETRY_MS = 300;

/** The first retry may itself wait on a slow server; show the page by then. */
const SETTLE_MS = 3_000;

async function ask(store: Store, subject: string): Promise<void> {
  // Peer links may have dropped while nothing was open; wake them too.
  resumePeerLinks(store);

  try {
    await store.fetchResourceFromServer(subject);
  } catch {
    // Still not there. That is what the page already says, not an error to
    // report. A success replaces the page by the resource itself.
  }
}

/**
 * For a page that cannot show `subject` yet: asks for it again by itself, with
 * growing gaps, and at once when the server connects. Without this a "not
 * found" stays until someone presses Retry: the store only repeats transport
 * errors, and only on a reconnect. Give the page the subject as its `key`.
 */
export function useKeepRetrying(
  subject: string,
  {
    enabled,
    quick,
    hold,
  }: {
    enabled: boolean;
    /** There is a fresh failure to retry before showing anything. */
    quick: boolean;
    /** Something else the page waits for before it can say what is wrong. */
    hold: boolean;
  },
) {
  const store = useStore();
  const [asked, setAsked] = useState(false);
  const [waited, setWaited] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    if (!enabled) return;

    let attempt = 0;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout>;

    const run = async () => {
      const id = ++latest;
      clearTimeout(timer);
      await ask(store, subject);

      // Unmounted, or a reconnect started a newer attempt.
      if (id !== latest) return;
      setAsked(true);
      schedule();
    };

    const schedule = () => {
      timer = setTimeout(
        run,
        RETRY_DELAYS_MS[Math.min(attempt++, RETRY_DELAYS_MS.length - 1)],
      );
    };

    if (quick) timer = setTimeout(run, FIRST_RETRY_MS);
    else schedule();

    const settle = setTimeout(() => setWaited(true), SETTLE_MS);
    const unsubscribe = store.on(StoreEvents.ConnectionChanged, connected => {
      if (!connected) return;
      attempt = 0;
      void run();
    });

    return () => {
      latest = -1;
      clearTimeout(timer);
      clearTimeout(settle);
      unsubscribe();
    };
    // `quick` only matters at the start: a later error is not a new page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, subject, enabled]);

  const retry = async () => {
    setRetrying(true);
    await ask(store, subject);
    setRetrying(false);
  };

  return {
    /** The first retry is still running: show a loader, not a verdict. */
    settling: enabled && quick && !waited && (hold || !asked),
    retrying,
    retry,
  };
}
