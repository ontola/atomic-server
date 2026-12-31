import * as React from 'react';
import {
  isTransportError,
  isUnauthorized,
  useStore,
  type Store,
} from '@tomic/react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { useSettings } from '../helpers/AppSettings';
import { ResourcePageProps } from './ResourcePage';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { paths } from '../routes/paths';
import { isRootWelcomeResourceError } from '../helpers/isRootWelcomeResourceError';
import { isDriveSignInError } from '../helpers/isDriveSignInError';
import { isOriginWithoutNode } from '../helpers/originNode';
import { RootWelcomeGate } from './RootWelcomeGate';
import { constructOpenURL } from '../helpers/navigation';
import { DriveUnavailable } from './DriveUnavailable';
import { ResourceNotice } from './ResourceNotice';
import { PillButton, Subtitle } from './getting-started/chrome';
import { Spinner } from '../components/Spinner';
import { useDesktopDriveRoute } from '../hooks/useDesktopDriveRoute';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { isPrivateDrive } from '../helpers/isPrivateDrive';
import {
  isDidMissingLocally,
  isDriveNotOnThisDevice,
} from '../helpers/isDriveNotOnThisDevice';
import {
  desktopServers,
  watchMissingDesktopPage,
} from '../helpers/managed/desktopDrive';
import { prepareNotificationTarget } from '../helpers/notifications/notificationTarget';
import { sameDrive } from '../helpers/driveSubjects';

import type { JSX } from 'react';

/** In the desktop app the server that refused need not be the one in use, which
 * would answer that the page does not exist. */
async function retryAccess(store: Store, subject: string) {
  if (
    desktopServers(store) &&
    (await prepareNotificationTarget(store, subject)) !== 'missing'
  )
    return;

  await store.fetchResourceFromServer(subject).catch(() => undefined);
}

/**
 * A View for Resource Errors. Not to be confused with the CrashPage, which is
 * for App wide errors.
 */
function ErrorPage({
  resource,
  error,
}: ResourcePageProps & {
  /** The snapshot's error. Absent for a drive placeholder that timed out. */
  error: Error | undefined;
}): JSX.Element {
  const { agent, baseURL, drive, setDrive } = useSettings();
  const store = useStore();
  const { privateDrive, loading: privateDriveLoading } = usePrivateDrive();
  const localMiss = isDidMissingLocally(error);
  const route = useDesktopDriveRoute(
    localMiss && drive ? drive : resource.subject,
  );
  React.useLayoutEffect(() => {
    if (!localMiss || !drive || !error) return;

    return watchMissingDesktopPage(store, drive, resource.subject, error);
  }, [store, drive, resource.subject, error, localMiss]);
  const navigate = useNavigate();
  const location = useLocation();

  const isHomeWelcome = isRootWelcomeResourceError(resource, agent, baseURL);
  // Not signed in + can't read this (non-home) resource → send to the welcome
  // panel's sign-in step, carrying the resource as `next` so we return the user
  // here once they sign in. (Already signed in? No redirect — that agent just
  // lacks access, handled below.)
  const isDriveSignIn = isDriveSignInError(resource, agent, baseURL, {
    originWithoutNode: isOriginWithoutNode(store.getServerUrl()),
  });
  const shouldGoToWelcome = (!agent && isHomeWelcome) || isDriveSignIn;

  React.useEffect(() => {
    if (!shouldGoToWelcome) return;
    if (location.pathname === paths.welcome) return;

    navigate({
      to: paths.welcome,
      search: {
        next: isDriveSignIn ? resource.subject : undefined,
        from_portal: undefined,
      },
      replace: true,
    });
  }, [
    location.pathname,
    navigate,
    shouldGoToWelcome,
    isDriveSignIn,
    resource.subject,
  ]);

  if (
    shouldGoToWelcome ||
    isRootWelcomeResourceError(resource, agent, baseURL)
  ) {
    // Redirect effect above will handle the URL; render something safe meanwhile.
    return <RootWelcomeGate subject={baseURL || resource.subject} />;
  }

  if (isUnauthorized(error)) {
    if (!agent) {
      // Redirect effect above will handle the URL.
      return <RootWelcomeGate subject={baseURL || resource.subject} />;
    }

    return (
      <ResourceNotice
        title='This account does not have access'
        subject={resource.subject}
        error={error}
        actions={
          <>
            <PillButton
              onClick={() =>
                navigate({
                  to: paths.welcome,
                  search: { next: resource.subject, from_portal: undefined },
                })
              }
            >
              Use another account
            </PillButton>
            <PillButton
              subtle
              onClick={() => void retryAccess(store, resource.subject)}
            >
              Retry
            </PillButton>
          </>
        }
      >
        <Subtitle>
          You’re signed in, but this account cannot read this resource. Open it
          with the account that owns it, or ask its owner to share it with you.
        </Subtitle>
      </ResourceNotice>
    );
  }

  // The open drive, or for a problem with that drive the personal one.
  const home = [drive, privateDrive].find(
    d => d && !sameDrive(resource.subject, d),
  );
  const openHome = home && (
    <PillButton
      subtle
      onClick={() => {
        setDrive(home);
        navigate({ to: constructOpenURL(home) });
      }}
    >
      Open your drive
    </PillButton>
  );

  // Deleted on this device, for example by going back in history to
  // something that was removed. Retrying cannot bring it back.
  if (store.isDestroyed(resource.subject)) {
    return (
      <ResourceNotice
        title='This page no longer exists'
        subject={resource.subject}
        actions={
          <>
            {openHome}
            <PillButton
              subtle={!!home}
              onClick={() => navigate({ to: paths.newDrive })}
            >
              Choose a template
            </PillButton>
          </>
        }
      >
        <Subtitle>It was deleted on this device.</Subtitle>
      </ResourceNotice>
    );
  }

  // The desktop router may still be opening the node or resolving a
  // hosted copy. A transient connection failure is no reason to restore.
  if (route === 'checking' && (localMiss || isTransportError(error)))
    return <Spinner centered />;

  const missingDrive =
    !error || isDriveNotOnThisDevice(resource.subject, error, store, drive);

  return (
    <DriveUnavailable
      key={resource.subject}
      subject={resource.subject}
      error={error}
      drive={missingDrive}
      // The private drive and what is in it is the person's own vault: never
      // "not on this device", whichever item is open.
      vault={
        missingDrive &&
        (isPrivateDrive(drive, privateDrive, privateDriveLoading) ||
          isPrivateDrive(resource.subject, privateDrive, privateDriveLoading))
      }
      action={openHome}
    >
      {resource.subject === baseURL && (
        <Subtitle>
          If you have not set up an identity on this server yet,{' '}
          <AtomicLink path={paths.onboarding}>create one here</AtomicLink>.
        </Subtitle>
      )}
    </DriveUnavailable>
  );
}

export default ErrorPage;

export { ErrorBoundary } from '@tomic/resource-ui/components/ErrorBoundary';
