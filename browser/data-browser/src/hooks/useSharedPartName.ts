import { core, useResources, type Resource } from '@tomic/react';
import { sameDrive } from '../helpers/driveSubjects';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { usePrivateDriveList } from './usePrivateDriveList';

/**
 * The name a drive goes by for someone who cannot read its root: that of the
 * first resource shared with them that lives on it (#2992). Someone invited to
 * the folder "Intern" sees the drive as "Intern", not as an unreadable drive.
 */
export function sharedPartName(
  shared: Iterable<Resource>,
  drive: string,
): string | undefined {
  for (const resource of shared) {
    if (resource.error || sameDrive(resource.subject, drive)) continue;
    const host = stampedDrive(resource);
    const name = resource.get(core.properties.name);

    if (host && sameDrive(host, drive) && typeof name === 'string' && name) {
      return name;
    }
  }

  return undefined;
}

/** {@link sharedPartName} over the person's "Shared with me" list. */
export function useSharedPartName(): (drive: string) => string | undefined {
  const [sharedWithMe] = usePrivateDriveList(core.properties.sharedWithMe);
  const resources = useResources(sharedWithMe);

  return drive => sharedPartName(resources.values(), drive);
}
