import {
  ErrorType,
  isAtomicError,
  isLocalNetworkHeldError,
  isNotAvailableLocally,
  isNotFound,
  isServerUnreachable,
  isTransportError,
  isUnauthorized,
} from '@tomic/react';
import { isDidMissingLocally } from './isDriveNotOnThisDevice';

const isTimeout = (error: Error): boolean =>
  error.name === /* @wc-ignore */ 'TimeoutError' ||
  /timed? out|timeout|no answer in time/i.test(error.message);

/** No request was made: it waits for permission to use the local network, or a
 * hosted page cannot reach this computer. That says nothing about the server. */
const wasNeverAsked = (error: Error): boolean =>
  isLocalNetworkHeldError(error) ||
  (isTransportError(error) &&
    error.message.startsWith(/* @wc-ignore */ 'Not fetched:'));

/** Whether the server could not be reached. Not when it was slow or never
 * asked, or when only this device was asked. */
export const isDriveServerDown = (error: Error): boolean =>
  isServerUnreachable(error) ||
  (isTransportError(error) &&
    !wasNeverAsked(error) &&
    !isNotAvailableLocally(error) &&
    !isTimeout(error));

/** Give the user a next step without exposing request URLs or server payloads.
 * `of` is what failed to load: a whole drive, several of them, or one item in
 * a drive. */
export function driveLoadReason(
  error: Error,
  of: 'drive' | 'drives' | 'item' = 'drive',
): string {
  const several = of === 'drives';

  if (isUnauthorized(error)) {
    if (several) {
      return 'This account doesn’t have access. Ask the owners to share them with you.';
    }

    return 'This account doesn’t have access. Ask the owner to share it with you.';
  }

  if (isServerUnreachable(error)) {
    return 'Couldn’t reach the server. Check your connection.';
  }

  if (isNotAvailableLocally(error) || isDidMissingLocally(error)) {
    if (of === 'item') {
      return 'The data isn’t available on this device. Check your sync settings.';
    }

    return several
      ? 'These drives aren’t on this device yet. Open them to restore or sync them.'
      : 'This drive isn’t on this device yet. Open it to restore or sync it.';
  }

  if (/not enrolled for sync/i.test(error.message)) {
    return several
      ? 'This server isn’t set up to sync these drives. Check your sync settings.'
      : 'This server isn’t set up to sync this drive. Check your sync settings.';
  }

  if (isNotFound(error)) return 'The requested data couldn’t be found.';

  if (isTimeout(error)) {
    return 'The request timed out. Try again in a moment.';
  }

  if (isTransportError(error) && !wasNeverAsked(error))
    return 'Couldn’t reach the server. Check your connection.';

  if (isAtomicError(error) && error.type === ErrorType.Server) {
    return 'The server couldn’t complete the request. Try again later.';
  }

  return several
    ? 'Open the drives to check whether their data is available.'
    : 'Open the drive to check whether its data is available.';
}
