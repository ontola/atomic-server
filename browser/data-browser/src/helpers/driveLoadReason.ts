import {
  ErrorType,
  isAtomicError,
  isNotAvailableLocally,
  isNotFound,
  isServerUnreachable,
  isTransportError,
  isUnauthorized,
} from '@tomic/react';
import { isDidMissingLocally } from './isDriveNotOnThisDevice';

/** Give the user a next step without exposing request URLs or server payloads. */
export function driveLoadReason(error: Error): string {
  if (isUnauthorized(error)) {
    return 'This account doesn’t have access. Ask the owner to share it with you.';
  }

  if (isServerUnreachable(error)) {
    return 'Couldn’t reach the server. Check your connection.';
  }

  if (isNotAvailableLocally(error) || isDidMissingLocally(error)) {
    return 'The data isn’t available on this device. Check your sync settings.';
  }

  if (/not enrolled for sync/i.test(error.message)) {
    return 'This server isn’t set up to sync this drive. Check your sync settings.';
  }

  if (isNotFound(error)) return 'The requested data couldn’t be found.';

  if (
    error.name === /* @wc-ignore */ 'TimeoutError' ||
    /timed? out|timeout/i.test(error.message)
  ) {
    return 'The request timed out. Try again in a moment.';
  }

  if (isTransportError(error))
    return 'Couldn’t reach the server. Check your connection.';

  if (isAtomicError(error) && error.type === ErrorType.Server) {
    return 'The server couldn’t complete the request. Try again later.';
  }

  return 'Open the drive to check whether its data is available.';
}
