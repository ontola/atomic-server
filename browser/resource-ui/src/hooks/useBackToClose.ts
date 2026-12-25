import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import {
  useOptionalResourceUIHost,
  type ResourceHistory,
} from '../ResourceUIHost.js';

/**
 * A Back this hook issued that the browser has not carried out yet. The
 * browser's `history.back()` is asynchronous: a layer that pushes its entry
 * before that Back lands (a menu item opening another menu, say) has its new
 * entry popped instead, and closes at once. Such a layer waits for this.
 */
let pendingBack: Promise<void> | undefined;

/**
 * For a menu item that navigates only after some async work: by then the menu
 * has closed and its Back may still be on its way, which would undo the
 * navigation. Call it in the click, and await it before navigating.
 */
export async function layerClosed(): Promise<void> {
  // The closing layer issues its Back in an effect, after this event.
  await new Promise(resolve => setTimeout(resolve));
  await pendingBack;
}

/** Never wait longer than this for a Back the browser ignored. */
const BACK_TIMEOUT_MS = 1000;

function popEntry(history: ResourceHistory): void {
  const done = new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };

    const timer = setTimeout(finish, BACK_TIMEOUT_MS);
    const unsubscribe = history.subscribe(finish);
  });
  pendingBack = done;
  void done.then(() => {
    if (pendingBack === done) pendingBack = undefined;
  });
  history.back();
}

/**
 * Makes the browser (or phone) Back button close a transient layer such as a
 * menu, instead of navigating away underneath it.
 *
 * While `open`, a history entry is pushed on the current page. Back pops that
 * entry, which calls `onClose`. When the layer closes by any other means
 * (Escape, click away) the entry is popped again, so Back doesn't land on a
 * dead step.
 *
 * An item that navigates (or opens something by navigating) changes the
 * location first. The entry then no longer belongs to the page on top, so it
 * is left alone instead of popped: popping would undo the navigation. That
 * leaves one extra step underneath, which is the price of not deferring the
 * item's own action. Without a router (tests, isolated stories) the hook
 * does nothing.
 */
export function useBackToClose(open: boolean, onClose: () => void) {
  const history = useOptionalResourceUIHost()?.history;
  const entry = useRef<string | undefined>(undefined);
  const entryHref = useRef<string | undefined>(undefined);
  const close = useEffectEvent(onClose);

  const ownsEntry = useCallback(
    () =>
      !!history &&
      !!entry.current &&
      'backToClose' in history.location.state &&
      history.location.state.backToClose === entry.current &&
      history.location.href === entryHref.current,
    [history],
  );

  useEffect(() => {
    if (!history) return;

    return history.subscribe(() => {
      if (entry.current && !ownsEntry()) {
        entry.current = undefined;
        close();
      }
    });
  }, [history, ownsEntry]);

  useEffect(() => {
    if (!history) return;

    if (open && !entry.current) {
      const push = () => {
        entry.current = crypto.randomUUID();
        entryHref.current = history.location.href;
        history.push(history.location.href, {
          ...history.location.state,
          backToClose: entry.current,
        });
      };

      if (!pendingBack) {
        push();

        return;
      }

      let cancelled = false;
      void pendingBack.then(() => {
        if (!cancelled && !entry.current) push();
      });

      return () => {
        cancelled = true;
      };
    } else if (!open && entry.current) {
      const owned = ownsEntry();
      entry.current = undefined;

      if (owned) popEntry(history);
    }
  }, [open, history, ownsEntry]);
}
