import {
  NOT_AVAILABLE_LOCALLY_MESSAGE,
  NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE,
  isNotAvailableLocally,
} from '@tomic/react';

/**
 * The answer for a DID this device holds no copy of ("DID Resource … not
 * found locally"). It is a plain not-found, not a transport error, so a drive
 * missing on a newly signed-in computer used to land on the raw error page
 * instead of the Cloud Vault restore.
 */
export const isDidMissingLocally = (error?: Error): boolean =>
  !!error && /DID Resource .+ not found locally/.test(error.message);

/**
 * Whether the error page should explain that a drive is not on this device
 * (and offer to restore or wait for it) rather than show a raw error.
 *
 * Only for a whole drive this device lacks, or when there is no server at all:
 * an item missing from a drive this device does hold was more likely deleted,
 * and the plain error page still offers the vault restore. The open drive
 * counts as a drive even before this device registered it.
 */
export function isDriveNotOnThisDevice(
  subject: string,
  error: Error | undefined,
  store: {
    isUnhostedDrive(subject: string): boolean;
    normalizeSubject(subject: string): string;
  },
  openDrive: string | undefined,
): boolean {
  if (!error) return false;

  if (isNotAvailableLocally(error)) {
    if (
      error.message === NOT_AVAILABLE_LOCALLY_MESSAGE ||
      error.message === NOT_AVAILABLE_SERVER_UNREACHABLE_MESSAGE
    )
      return true;
  } else if (!isDidMissingLocally(error)) {
    return false;
  }

  return (
    store.isUnhostedDrive(subject) ||
    (!!openDrive &&
      store.normalizeSubject(subject) === store.normalizeSubject(openDrive))
  );
}
