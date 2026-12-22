import { server, type Resource, type Store } from '@tomic/react';

/** Server-managed property stamping every resource with its drive at genesis. */
export const DRIVE_PROP = 'https://atomicdata.dev/properties/drive';

/**
 * The drive a resource lives in, read from its genesis-stamped `drive`
 * property. That stamp comes with the resource itself, so this works for
 * someone who can read the resource but not its drive or other ancestors.
 *
 * A resource with no stamp is itself a drive root ("top-level resources ARE
 * their own drive", see `commit.rs`): a Drive is its own drive. Anything else
 * is unknown; never guess a non-drive resource to be its own drive.
 */
export function stampedDrive(
  resource: Resource,
  subject = resource.subject,
): string | undefined {
  const stamp = resource.get(DRIVE_PROP) as unknown;

  if (typeof stamp === 'string' && stamp.length > 0) {
    return stamp;
  }

  return resource.getClasses().includes(server.classes.drive)
    ? subject
    : undefined;
}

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
