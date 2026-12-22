import {
  core,
  isAtomicIdentifier,
  useArray,
  useResourceSnapshot,
  useString,
} from '@tomic/react';
import { driveDisplayName } from '../../helpers/driveDisplayName';
import { sameDrive } from '../../helpers/driveSubjects';

/** The current drive may have a local handle before its classes arrive.
 * Classless resources elsewhere still have a valid default view. */
export function isDrivePlaceholder(
  subject: string,
  drive: string | undefined,
  classes: readonly string[],
): boolean {
  return (
    !classes.length && isAtomicIdentifier(subject) && sameDrive(subject, drive)
  );
}

export function useDrivePresentation(drive: string) {
  const { resource, error, loading } = useResourceSnapshot(drive);
  const [classes] = useArray(resource, core.properties.isA);
  const [name] = useString(resource, core.properties.name);
  const pending =
    !error && !classes.length && (loading || isAtomicIdentifier(drive));

  return {
    resource,
    error,
    pending,
    // useTitle falls back to the raw (possibly truncated) subject.
    label: driveDisplayName(error ? undefined : name, drive),
  };
}
