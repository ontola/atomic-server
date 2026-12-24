import { server, useCanWrite, useResource, type Resource } from '@tomic/react';
import { sameDrive } from '../../helpers/driveSubjects';
import { usePrivateDrive } from '../../hooks/usePrivateDrive';
import { useDriveOnlyOnDevices } from '../Share/useDriveOnlyOnDevices';

export interface SharedTarget {
  /** `resource`: only what is assigned gets shared, through the drive's
   * server. `drive`: no server holds the drive, so it is shared as a whole. */
  kind: 'resource' | 'drive';
  target: Resource;
}

export type InviteTarget =
  | SharedTarget
  | { kind: 'blocked'; reason: 'part' | 'read-only' | 'personal' };

/**
 * What someone invited by email to `subject` gets access to, as little as the
 * drive allows. Undefined while that is still loading.
 */
export function useInviteTarget({
  subject,
  part,
  drive,
}: {
  subject: string;
  /** A comment or a checklist item: a piece of a page, not a resource. */
  part: boolean;
  drive?: string;
}): InviteTarget | undefined {
  const resource = useResource(part ? undefined : subject);
  const driveResource = useResource(drive);
  const canWrite = useCanWrite(resource);
  const canWriteDrive = useCanWrite(driveResource);
  const onlyOnDevices = useDriveOnlyOnDevices(drive ?? '', !!drive);
  const { privateDrive, loading } = usePrivateDrive();
  const wholeDrive = onlyOnDevices || resource.hasClasses(server.classes.drive);

  if (part) return { kind: 'blocked', reason: 'part' };
  if (!drive || !resource.isReady()) return undefined;
  // Never offer the personal drive while it is unknown which one that is.
  if (wholeDrive && loading) return undefined;
  if (wholeDrive && sameDrive(drive, privateDrive))
    return { kind: 'blocked', reason: 'personal' };
  if (!canWrite || (onlyOnDevices && !canWriteDrive))
    return { kind: 'blocked', reason: 'read-only' };

  return onlyOnDevices
    ? { kind: 'drive', target: driveResource }
    : { kind: 'resource', target: resource };
}
