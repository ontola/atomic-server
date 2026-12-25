import {
  core,
  dataBrowser,
  server,
  useArray,
  useCanWrite,
  useResource,
  useResourceSnapshot,
  useString,
  type Resource,
} from '@tomic/react';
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
  const { resource, ready } = useResourceSnapshot(part ? undefined : subject);
  const [about] = useString(resource, dataBrowser.properties.about);
  const [classes] = useArray(resource, core.properties.isA);
  const driveResource = useResource(drive);
  const canWrite = useCanWrite(resource);
  const canWriteDrive = useCanWrite(driveResource);
  const onlyOnDevices = useDriveOnlyOnDevices(drive ?? '', !!drive);
  const { privateDrive, loading } = usePrivateDrive();
  const wholeDrive = onlyOnDevices || classes.includes(server.classes.drive);

  if (part) return { kind: 'blocked', reason: 'part' };
  if (!drive || !ready) return undefined;
  // An assigned comment or checklist item has a task resource of its own: one
  // without a class, `about` the page (`commentTask.ts`, `docTask.ts`). Sharing
  // just that would assign something whose page they cannot open. An ordinary
  // row can be `about` something too, but it has a page itself.
  if (about && classes.length === 0) return { kind: 'blocked', reason: 'part' };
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
