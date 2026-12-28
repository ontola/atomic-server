import { server, type Store } from '@tomic/react';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { restoreOnAccountList } from '../hooks/useAccountDriveCatalog';
import { sameDrive } from './driveSubjects';

/**
 * The drive an accepted invite lands in: the invited resource's stamped
 * drive. Walking the parent chain instead stopped at the first ancestor the
 * invitee cannot read, so an invite to a folder of a private drive found no
 * drive at all and left the invitee in their own private drive (#2992).
 * Selecting the drive shares nothing: read rights stay per resource, and the
 * sidebar lists only what the invitee can read.
 */
export async function inviteHostDrive(
  store: Store,
  destination: string,
): Promise<string | undefined> {
  await store.fetchResourceFromServer(destination);
  const target = store.resources.get(destination);

  if (!target || target.error) {
    return undefined;
  }

  return stampedDrive(target);
}

/**
 * The drive of an invite the agent already has access to, read through the
 * store. The access check has just read the target, so this reuses that copy
 * instead of asking the server again; a failed second read dropped the drive
 * although a good copy was present.
 */
export async function knownInviteDrive(
  store: Store,
  target: string,
): Promise<string | undefined> {
  try {
    const resource = await store.getResource(target);

    return resource.error ? undefined : stampedDrive(resource);
  } catch {
    return undefined;
  }
}

/**
 * Save `drive` on the signed-in agent's private drive, the list behind the
 * drive switcher and Settings → drives. For someone who opens an invite they
 * already accepted, e.g. on another device: accepting saves it, this path
 * skips accepting.
 */
export async function bookmarkDrive(
  store: Store,
  drive: string,
): Promise<void> {
  const home = await store.getResource(await store.privateDriveSubject());

  if (home.error || sameDrive(home.subject, drive)) return;

  const saved =
    (home.get(server.properties.drives) as string[] | undefined) ?? [];

  if (!saved.some(subject => sameDrive(subject, drive))) {
    home.push(server.properties.drives, [drive], true);
    await home.save();
  }

  void restoreOnAccountList(drive);
}
