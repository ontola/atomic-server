import { useEffect, useState } from 'react';
import {
  isAtomicIdentifier,
  nativeHostOf,
  StoreEvents,
  useStore,
  type NativeLookup,
  type Store,
} from '@tomic/react';
import { resumePeerLinks } from '../helpers/browserPeerSync';

/** The gaps between two attempts. The last one repeats. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000];

/** A first failure is often over at once, so ask again before showing it. */
const FIRST_RETRY_MS = 300;

/** The first retry may itself wait on a slow server; show the page by then. */
const SETTLE_MS = 3_000;

/** Returns what the host app found, in a page that has one. */
async function ask(
  store: Store,
  subject: string,
  drive?: string,
): Promise<NativeLookup | undefined> {
  // Peer links may have dropped while nothing was open; wake them too.
  resumePeerLinks(store);

  // A page in the app has no server of its own: the app asks one, and the
  // read below then finds what it brought.
  const lookup = isAtomicIdentifier(subject)
    ? await nativeHostOf(store)?.fetchMissing(subject, drive)
    : undefined;

  try {
    await store.fetchResourceFromServer(subject);
  } catch {
    // Still not there. That is what the page already says, not an error to
    // report. A success replaces the page by the resource itself.
  }

  return lookup;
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
    drive,
    enabled,
    quick,
    hold,
  }: {
    /** The drive the subject is in, as far as known. */
    drive?: string;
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
  const [lookup, setLookup] = useState<NativeLookup>();

  useEffect(() => {
    if (!enabled) return;

    let attempt = 0;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout>;

    const run = async () => {
      const id = ++latest;
      clearTimeout(timer);
      const result = await ask(store, subject, drive);

      // Unmounted, or a reconnect started a newer attempt.
      if (id !== latest) return;
      setLookup(result);
      setAsked(true);
      // Deleted here stays deleted here: only Retry asks again.
      if (result !== 'deleted') schedule();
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
  }, [store, subject, drive, enabled]);

  const retry = async () => {
    setRetrying(true);
    setLookup(await ask(store, subject, drive));
    setRetrying(false);
  };

  return {
    /** The first retry is still running: show a loader, not a verdict. */
    settling: enabled && quick && !waited && (hold || !asked),
    retrying,
    retry,
    /** Why the host app could not bring it, as of the last attempt. */
    lookup,
  };
}
