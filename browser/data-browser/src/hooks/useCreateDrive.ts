import { core, useResources, useStore, type Resource } from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { rememberDesktopDriveServer } from '../helpers/managed/desktopDrive';
import { constructOpenURL } from '../helpers/navigation';
import {
  createOptionsFor,
  type NewDrivePlace,
} from '../helpers/newDrivePlaces';
import { prepareTemplateDrive } from '../chunks/Templates/prepareTemplateDrive';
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

/**
 * Returns a function that creates a drive on `place`, named "My drive"
 * (numbered when the device already has one), makes it the current drive and
 * opens it. The name is changed later on the drive page.
 * Rejects when creating fails; callers must show the error.
 */
export function useCreateDrive(): (
  place: NewDrivePlace,
  options?: { skipNavigation?: boolean },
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

        return resource;
      } finally {
        inFlight = undefined;
      }
    })();

    return inFlight.then(resource => {
      if (!options?.skipNavigation)
        navigate(constructOpenURL(resource.subject));

      return resource;
    });
  };
}
