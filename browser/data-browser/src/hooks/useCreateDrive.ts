import {
  core,
  useResources,
  useStore,
  type Resource,
  type Store,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { rememberDesktopDriveServer } from '../helpers/managed/desktopDrive';
import { constructOpenURL } from '../helpers/navigation';
import {
  createOptionsFor,
  type NewDrivePlace,
} from '../helpers/newDrivePlaces';
import { serverLabel } from '../helpers/serverUrl';
import { createFlush } from '../embed/flush';
import { putDriveOnServer } from '../embed/hostActions';
import { prepareTemplateDrive } from '../chunks/Templates/prepareTemplateDrive';
import { paths } from '../routes/paths';
import { showUiHint } from './uiHint';
import { useSavedDrives } from './useSavedDrives';
import { useNavigateWithTransition } from './useNavigateWithTransition';

/** One creation at a time, so a double click or a StrictMode re-run shares it. */
let inFlight: Promise<Resource> | undefined;

/**
 * "My drive" when the name is free, otherwise the lowest "My drive N" (N >= 2)
 * that no drive on the device uses. Keep in line with the onboarding regex in
 * useOnboardingProgress.
 */
export function nextDriveName(existing: Iterable<string | undefined>): string {
  const taken = new Set(existing);
  if (!taken.has('My drive')) return 'My drive';

  let n = 2;
  while (taken.has(`My drive ${n}`)) n++;

  return `My drive ${n}`;
}

/** The drive was made, but on this device: the chosen server does not have it. */
export class DriveStayedHereError extends Error {
  public constructor(
    public readonly drive: Resource,
    server: string,
    reason: unknown,
  ) {
    const why = reason instanceof Error ? reason.message : String(reason);
    super(
      `The drive is on this device. It could not be put on ${serverLabel(server)}: ${why}`,
    );
  }
}

/** The Flutter app holds the drive; it copies it to the chosen server. */
async function moveToServer(store: Store, drive: Resource, server: string) {
  try {
    const db = store.getClientDb();
    // The app copies what it holds, so it has to hold all of it.
    if (db) await createFlush(store, db)();
    await putDriveOnServer(drive.subject, server);
  } catch (e) {
    throw new DriveStayedHereError(drive, server, e);
  }
}

/**
 * Returns a function that creates a drive on `place`, named "My drive"
 * (numbered when the device already has one), makes it the current drive and
 * opens it. The name is changed later on the drive page. For `cloud` it opens
 * the drive's Sync page instead, also with `skipNavigation`: the person turns
 * Cloud Server on there, nothing here does. `replace` is asked once the drive
 * is there: whether it takes the current page's place in the history.
 * Rejects when creating fails; callers must show the error. After a
 * {@link DriveStayedHereError} there is a drive, which callers have to open.
 */
export function useCreateDrive(): (
  place: NewDrivePlace,
  options?: { skipNavigation?: boolean; replace?: () => boolean },
) => Promise<Resource> {
  const store = useStore();
  const { drive: previousDrive, setDrive } = useSettings();
  const navigate = useNavigateWithTransition();
  const [savedDrives] = useSavedDrives();
  const savedResources = useResources(savedDrives);

  return (place, options) => {
    inFlight ??= (async () => {
      try {
        await prepareTemplateDrive(store);
        const where = createOptionsFor(store, place);
        const resource = await store.createDrive(
          nextDriveName(
            savedDrives.map(
              subject =>
                savedResources.get(subject)?.get(core.properties.name) as
                  | string
                  | undefined,
            ),
          ),
          {
            personal: false,
            ...where,
          },
        );
        if (where.server)
          rememberDesktopDriveServer(store, resource.subject, where.server);
        await store.notifyResourceManuallyCreated(resource);
        // Only worth pointing at the switcher when there is a drive to go back to.
        if (previousDrive && previousDrive !== resource.subject)
          showUiHint(
            'drive-switcher',
            'Switch back to your previous drive here',
            {
              force: true,
            },
          );
        setDrive(resource.subject);
        if (store.noServer && place !== 'device')
          await moveToServer(store, resource, place);

        return resource;
      } finally {
        inFlight = undefined;
      }
    })();

    return inFlight.then(resource => {
      const to =
        place === 'cloud'
          ? `${paths.sync}&drive=${encodeURIComponent(resource.subject)}`
          : constructOpenURL(resource.subject);
      if (place === 'cloud' || !options?.skipNavigation)
        navigate({ to, replace: options?.replace?.() });

      return resource;
    });
  };
}
