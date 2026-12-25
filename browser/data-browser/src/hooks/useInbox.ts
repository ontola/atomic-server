import {
  core,
  notifications,
  useCollection,
  useCollectionPage,
  useResources,
  type Resource,
} from '@tomic/react';
import { usePrivateDrive } from './usePrivateDrive';
import { usePrivateDriveSync } from './usePrivateDriveSync';
import { dedupeBySource, isUnread } from '../helpers/notifications/inbox';

const PAGE_SIZE = 100;

/**
 * The signed-in person's notifications, newest first, one per source, live.
 * Found by class in the private drive rather than by walking the Inbox, so
 * copies made by another device count as soon as they sync.
 */
export function useInbox(): {
  items: Resource[];
  unread: number;
  ready: boolean;
  /** True until the list is known: the query ran and every member loaded. */
  loading: boolean;
  privateDrive: string | undefined;
} {
  const { privateDrive, loading: resolvingDrive } = usePrivateDrive();
  const { collection, ready, invalidateCollection } = useCollection(
    {
      property: core.properties.isA,
      value: privateDrive ? notifications.classes.notification : undefined,
      drive: privateDrive,
      sort_by: notifications.properties.occurredAt,
      sort_desc: true,
    },
    { pageSize: PAGE_SIZE },
  );

  usePrivateDriveSync(privateDrive, invalidateCollection);

  const members = useCollectionPage(ready ? collection : undefined, 0);
  const resources = useResources(privateDrive ? members : []);

  const loaded = [...resources.values()].filter(
    r =>
      !r.loading &&
      !r.error &&
      r.hasClasses(notifications.classes.notification),
  );
  const items = dedupeBySource(loaded);
  const isReady = ready && !!privateDrive;

  return {
    items,
    unread: items.filter(isUnread).length,
    ready: isReady,
    loading: privateDrive
      ? !ready || [...resources.values()].some(r => r.loading)
      : resolvingDrive,
    privateDrive,
  };
}
