import type { Store } from '@tomic/react';

/**
 * Typing waits in a debounce timer before it is saved, and the write to the
 * local database is asynchronous, so a page that goes away takes the last edit
 * with it (#2013). Start those saves as soon as the page may go, and let the
 * browser ask first while an edit really is stored nowhere yet.
 */
export function saveBeforeLeaving(store: Store): void {
  const flush = () => void store.flushScheduledSaves();

  window.addEventListener('beforeunload', event => {
    if (store.hasUnstoredEdits()) event.preventDefault();
    flush();
  });
  // Mobile browsers skip `beforeunload`; there, hiding the page is the signal.
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
}
