import toast from 'react-hot-toast';
import {
  asError,
  isReadOnlyRefusal,
  RetiredReadError,
  SaveQueuedError,
} from '@tomic/react';
import { STORAGE_BLOCKED_ERROR_NAME } from '@tomic/lib';
import { storageErrorsOwned } from '../helpers/onboardingStorage';
import {
  handleErrorBugsnag,
  reportStoreError,
} from '../helpers/loggingHandlers';
import { toastReportableError } from './reportableErrors';

/**
 * Logs the error, reports it, and shows it to the user in a toast that offers
 * to report it through the feedback dialog.
 *
 * Takes `unknown` rather than `Error` because it is wired to the two browser
 * hooks that hand over arbitrary values, and it used to read `.message` off
 * them directly. A null there threw a TypeError from inside the error handler
 * — which replaced the failure being reported with a louder, less useful one,
 * exactly when someone was trying to find out what went wrong.
 */
export const errorHandler = (thrown: unknown) => {
  // During desktop startup the drive can switch nodes while its first
  // reads are pending. Mounted readers follow the new route. A cancelled
  // write or a genuine server failure still needs to reach the user.
  if (thrown instanceof RetiredReadError) return;

  // A queued save is pending, not failed: the outbox sends it and the save
  // status shows it (as `store.notifyError` already decides). It still
  // reaches this handler as an unhandled rejection, for example from a create
  // dialog's `onSuccess`, which `useDialog` does not await.
  if (thrown instanceof SaveQueuedError) {
    console.info('[errorHandler] save queued, not failed:', thrown.message);

    return;
  }

  // An answer, not a fault, so it is not reported. One toast: the store and
  // the caller of the save both say it.
  if (isReadOnlyRefusal(thrown)) {
    toast.error('You can only read this, so nothing was changed.', {
      id: 'read-only',
    });

    return;
  }

  const e = asError(thrown);

  console.error(e);
  handleErrorBugsnag(e);
  reportStoreError(e);

  // The onboarding card already explains a blocked-storage failure; it is
  // still logged and reported above, only the duplicate toast is skipped.
  if (e.name === STORAGE_BLOCKED_ERROR_NAME && storageErrorsOwned()) return;

  toastReportableError(e);
};
