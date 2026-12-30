import * as Sentry from '@sentry/react';
import { coverWithBootSplash } from './bootSplash';

const RELOADED_KEY = 'atomic.staleChunkReloaded';

/**
 * Whether this tab already reloaded for a stale chunk. sessionStorage is a
 * per-viewer convenience: when it is unavailable we answer "yes", so a broken
 * storage can never turn a missing chunk into a reload loop.
 */
function claimReload(storage: () => Storage = () => sessionStorage): boolean {
  try {
    const s = storage();

    if (s.getItem(RELOADED_KEY)) return false;
    s.setItem(RELOADED_KEY, '1');

    return true;
  } catch {
    return false;
  }
}

/** How long to wait for the reload. The browser may ask the person first, who
 *  can choose to stay. */
const RELOAD_WAIT_MS = 5_000;

/** The reload under way. Resolves if the page is still here after the wait. */
let reloading: Promise<void> | undefined;

/** The errors of chunks that failed during that reload. */
const reloadErrors = new WeakSet<Error>();

/**
 * A tab that stays open across a deploy asks for a chunk the new build no
 * longer ships, and Vite raises `vite:preloadError`. Reload once per session
 * to pick up the new build. A second failure falls through, so a real outage
 * still shows up. Offline, a chunk fails because there is no network, not
 * because it is stale, and a reload would replace the running app with the
 * browser's "No internet" page, so the error falls through then too.
 *
 * The page goes on until the browser has the new one, so the splash covers the
 * error it shows meanwhile. The event is not prevented: `import()` would then
 * give `undefined` to code that expects a module, where a rejection is an
 * error it knows.
 */
export function handleStaleChunk(
  { payload }: Pick<VitePreloadErrorEvent, 'payload'>,
  reload: () => void = () => window.location.reload(),
  storage?: () => Storage,
  online: () => boolean = () => navigator.onLine !== false,
): void {
  if (!reloading) {
    if (!online() || !claimReload(storage)) return;

    const uncover = coverWithBootSplash();
    reloading = new Promise(resolve => {
      setTimeout(() => {
        reloading = undefined;
        uncover();
        resolve();
      }, RELOAD_WAIT_MS);
    });
    reload();
  }

  reloadErrors.add(payload);
}

/** Keeps the report of a chunk that the reload solves until it is clear that
 *  the page stays. A page that goes away never sends it. */
export function holdDuringReload(
  event: Sentry.Event,
  original: unknown,
): Sentry.Event | Promise<Sentry.Event> {
  return reloading && reloadErrors.has(original as Error)
    ? reloading.then(() => event)
    : event;
}

/** Set by `index.html` when it reloads because the app's script did not load. */
const BOOT_RETRY_KEY = 'atomic.bootRetryAt';

/**
 * The app's script runs, so the retry in `index.html` did its work. Without
 * this a second reload within 30 seconds could not be retried, and the page
 * stayed on "Loading AtomicServer…".
 */
export function forgetBootRetry(
  storage: () => Storage = () => sessionStorage,
): void {
  try {
    storage().removeItem(BOOT_RETRY_KEY);
  } catch {
    // Without storage there is no retry to forget.
  }
}

export function reloadOnStaleChunk(): void {
  window.addEventListener('vite:preloadError', event =>
    handleStaleChunk(event),
  );
  Sentry.addEventProcessor((event, hint) =>
    holdDuringReload(event, hint.originalException),
  );
}
