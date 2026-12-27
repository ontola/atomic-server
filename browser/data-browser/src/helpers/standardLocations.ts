import { dataBrowser, type Store } from '@tomic/react';
import { getOrCreateDriveLocation, standardSlots } from '@tomic/lib';

export { getOrCreateDriveLocation };

/** The Drive's Comments folder: default parent (= rights anchor) for comment Messages. */
export async function getOrCreateCommentsFolder(
  store: Store,
  driveSubject: string,
): Promise<string> {
  return getOrCreateDriveLocation(
    store,
    driveSubject,
    dataBrowser.properties.commentsFolder,
    standardSlots.comments,
  );
}

/** The Drive's Trash folder: where "Delete" in the sidebar parks resources. */
export const getOrCreateTrashFolder = (
  store: Store,
  driveSubject: string,
): Promise<string> => store.getOrCreateTrashFolder(driveSubject);

/** The Drive's follow-sessions ChatRoom: while an agent is being followed,
 *  their client logs which resources they visit here (issue #1229). */
export async function getOrCreateFollowSessionsChatroom(
  store: Store,
  driveSubject: string,
): Promise<string> {
  return getOrCreateDriveLocation(
    store,
    driveSubject,
    dataBrowser.properties.followSessionsChatroom,
    standardSlots.followSessions,
  );
}
