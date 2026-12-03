import { urls, useResource, useStore, useString } from '@tomic/react';
import { readSchema } from '@tomic/lib';
import { useEffect, useState } from 'react';

/**
 * The folder holding the agents apps on this drive write as, or undefined.
 * Found through the drive's `app-identities` pointer, whose property belongs
 * to the drive's own plugin schema and so has to be looked up first.
 */
export function useAppIdentitiesFolder(drive: string): string | undefined {
  const store = useStore();
  const driveResource = useResource(drive);
  const [pointer, setPointer] = useState<string>();
  const [folder] = useString(driveResource, pointer ?? 'urn:none');
  // The pointer property only exists once an app was made, so look again
  // whenever the drive changes.
  const [version] = useString(driveResource, urls.properties.commit.lastCommit);

  useEffect(() => {
    let cancelled = false;

    readSchema(store, drive).then(schema => {
      if (!cancelled) setPointer(schema.properties?.['app-identities']);
    });

    return () => {
      cancelled = true;
    };
  }, [store, drive, version]);

  return pointer ? folder : undefined;
}
