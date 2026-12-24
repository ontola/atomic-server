import type { Store } from '@tomic/react';
import { stampedDrive } from '@tomic/resource-ui/helpers/owningDrive';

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
