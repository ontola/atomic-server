import { useEffect, useState } from 'react';
import {
  core,
  unknownSubject,
  useStore,
  useValue,
  type Resource,
} from '@tomic/react';
import {
  loadDirectoryNavigation,
  isSyncablesDirectoryId,
  isSyncablesPlatformRoot,
} from '@helpers/syncableNavigationHints';

/** Resolve saved navigation metadata only for historical directory candidates. */
export function useSyncablesNavigation(resource: Resource) {
  const store = useStore();
  const drive = store.getDrive();
  const [localId] = useValue(resource, core.properties.localId);
  const candidate =
    isSyncablesDirectoryId(localId) && !isSyncablesPlatformRoot(localId);
  const [schema, setSchema] = useState<{
    drive: string;
    navigation?: Awaited<ReturnType<typeof loadDirectoryNavigation>>;
  }>();

  useEffect(() => {
    if (!candidate || !drive) return;
    let active = true;
    void loadDirectoryNavigation(store, drive)
      .then(navigation => {
        if (active) setSchema({ drive, navigation });
      })
      .catch(() => {
        // Unavailable metadata must not hide a legacy principal or directory.
        if (active) setSchema({ drive });
      });

    return () => {
      active = false;
    };
  }, [store, drive, candidate]);

  const [sourceKey] = useValue(
    resource,
    schema && schema.drive === drive
      ? (schema.navigation?.key ?? unknownSubject)
      : unknownSubject,
  );
  const loading = candidate && !!drive && schema?.drive !== drive;

  return {
    loading,
    isDirectory:
      !loading &&
      (candidate && schema?.drive === drive && schema?.navigation
        ? schema.navigation.isDirectory(localId, sourceKey)
        : isSyncablesDirectoryId(localId)),
  };
}
