import {
  core,
  SaveQueuedError,
  server,
  type Resource,
  type Store,
} from '@tomic/react';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';
import { restoreOnAccountList } from '../hooks/useAccountDriveCatalog';
import { sameDrive } from './driveSubjects';
import { desktopServers } from './managed/desktopDrive';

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
 * Put `target`, which was shared with the person, on the lists of `home`, their
 * private drive: Shared with me, and its `drive` in the drive switcher.
 */
export async function listShared(
  store: Store,
  home: Resource,
  target: string,
  drive: string | undefined,
): Promise<void> {
  home.push(core.properties.sharedWithMe, [target], true);

  const listed = drive && !sameDrive(drive, home.subject);

  if (listed) home.push(server.properties.drives, [drive], true);

  await saveLists(home);

  if (listed) restoreOnAccountList(store, drive);
}

async function saveLists(home: Resource): Promise<void> {
  try {
    await home.save();
  } catch (e) {
    // A private drive this server does not host waits for the app to
    // keep it on this device; the lists are written and come along.
    if (!(e instanceof SaveQueuedError)) throw e;
  }
}

/**
 * The person opened the notification that `target` was shared with them: list
 * it, as accepting an invite does. Nothing when they can't read it (any more).
 */
export async function openShared(store: Store, target: string): Promise<void> {
  const drive =
    (await inviteHostDrive(store, target)) ??
    // The desktop app can have read it from another server than the one in use.
    (desktopServers(store) && (await knownInviteDrive(store, target)));
  if (!drive) return;

  const home = await store.getResource(await store.privateDriveSubject());
  if (home.error) throw home.error;

  await listShared(store, home, target, drive);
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
 * skips accepting. And for a drive that came from another device.
 *
 * `false` when the private drive is not on this device (yet). Nothing is
 * written then: a list made here would take the place of the real one.
 */
export async function bookmarkDrive(
  store: Store,
  drive: string,
): Promise<boolean> {
  const home = await store.getResource(await store.privateDriveSubject());
  if (home.error || home.new || !home.isReady()) return false;

  if (sameDrive(home.subject, drive)) return true;

  const saved = home.getSubjects(server.properties.drives);
  const listed = saved.some(subject => sameDrive(subject, drive));

  if (!listed) home.push(server.properties.drives, [drive], true);

  // An earlier try may have changed the list and not saved it.
  if (!listed || home.hasUnsavedChanges()) await saveLists(home);

  restoreOnAccountList(store, drive);

  return true;
}
