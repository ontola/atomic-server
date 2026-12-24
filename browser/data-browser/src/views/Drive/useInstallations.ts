import { core, server, useAllMembers, useCollection } from '@tomic/react';

/**
 * Installations on a drive, live: a collection query subscribes to the
 * server, so an install (or an uninstall) shows up without a reload.
 */
export function useInstallations(drive: string): string[] {
  const { collection, ready } = useCollection(
    {
      property: core.properties.isA,
      value: drive ? server.classes.installation : undefined,
      drive,
    },
    { pageSize: 100 },
  );

  return useAllMembers(ready && drive ? collection : undefined);
}
