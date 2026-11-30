import * as Sentry from '@sentry/react';

import { isDev } from '../config';

let notifyBugsnag: ((e: Error) => void) | undefined;

/** Called by `initBugsnag` once Bugsnag has started. */
export function setBugsnagNotifier(notify: (e: Error) => void): void {
  notifyBugsnag = notify;
}

export function handleErrorBugsnag(e: Error): void {
  // Only when `initBugsnag` ran (an API key is configured). Calling `notify`
  // before `start` logs "Bugsnag.notify() was called before Bugsnag.start()"
  // for every error, on installs that never use Bugsnag.
  if (!isDev()) {
    notifyBugsnag?.(e);
  }
}

/** No-op unless Sentry was initialised (a DSN is configured and not in dev). */
export function reportStoreError(e: Error): void {
  Sentry.captureException(e, { tags: { source: 'store' } });
}
