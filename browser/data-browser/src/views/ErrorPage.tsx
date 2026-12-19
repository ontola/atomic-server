import * as React from 'react';
import { isTransportError, isUnauthorized, useStore } from '@tomic/react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import { ContainerWide } from '../components/Containers';
import { ErrorBlock } from '../components/ErrorLook';
import { Button } from '@tomic/ui/components/Button';
import { useSettings } from '../helpers/AppSettings';
import { ResourcePageProps } from './ResourcePage';
import { Column, Row } from '@tomic/ui/components/Row';
import { AtomicLink } from '@tomic/resource-ui/components/AtomicLink';
import { paths } from '../routes/paths';
import { isRootWelcomeResourceError } from '../helpers/isRootWelcomeResourceError';
import { isDriveSignInError } from '../helpers/isDriveSignInError';
import { isOriginWithoutNode } from '../helpers/originNode';
import { RootWelcomeGate } from './RootWelcomeGate';
import { VaultRestoreAction } from '../components/Vault/VaultRestoreAction';
import { constructOpenURL } from '../helpers/navigation';
import { DriveUnavailable } from './DriveUnavailable';
import { DriveLoading } from '../components/Drives/DriveLoading';
import { useDesktopDriveRoute } from '../hooks/useDesktopDriveRoute';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { isPrivateDrive } from '../helpers/isPrivateDrive';
import {
  isDidMissingLocally,
  isDriveNotOnThisDevice,
} from '../helpers/isDriveNotOnThisDevice';
import { watchMissingDesktopPage } from '../helpers/managed/desktopDrive';
import { driveDisplayName } from '../helpers/driveDisplayName';
import { sameDrive } from '../helpers/driveSubjects';

import type { JSX } from 'react';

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
  const { agent, baseURL, drive } = useSettings();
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
      <ContainerWide>
        <Column>
          <h1>This account does not have access</h1>
          <p>
            You’re signed in, but this account cannot read this resource. Open
            it with the account that owns it, or ask its owner to share it with
            you.
          </p>
          <Row wrapItems>
            <Button
              onClick={() =>
                navigate({
                  to: paths.welcome,
                  search: { next: resource.subject, from_portal: undefined },
                })
              }
            >
              Use another account
            </Button>
            <Button
              subtle
              onClick={() => store.fetchResourceFromServer(resource.subject)}
            >
              Retry
            </Button>
          </Row>
        </Column>
      </ContainerWide>
    );
  }

  // Deleted on this device, for example by going back in history to
  // something that was removed. Retrying cannot bring it back, so offer the way forward instead of a raw error.
  if (store.isDestroyed(resource.subject)) {
    const home = drive && drive !== resource.subject ? drive : undefined;

    return (
      <ContainerWide>
        <Column>
          <h1>This page no longer exists</h1>
          <p>It was deleted on this device.</p>
          <Row>
            {home && (
              <Button onClick={() => navigate({ to: constructOpenURL(home) })}>
                Open your drive
              </Button>
            )}
            <Button
              subtle={!!home}
              onClick={() => navigate({ to: paths.newDrive })}
            >
              Choose a template
            </Button>
          </Row>
        </Column>
      </ContainerWide>
    );
  }

  // The desktop router may still be opening the node or resolving a
  // hosted copy. A transient connection failure is no reason to restore.
  if (route === 'checking' && (localMiss || isTransportError(error)))
    return <DriveLoading syncing={false} />;

  // No copy here and nothing to fetch it from right now: an explanation that
  // keeps retrying (or restores from the vault), not a raw error.
  if (!error || isDriveNotOnThisDevice(resource.subject, error, store, drive)) {
    // The private drive and what is in it is the person's own vault: never
    // "not on this device", whichever item is open.
    const vault =
      isPrivateDrive(drive, privateDrive, privateDriveLoading) ||
      isPrivateDrive(resource.subject, privateDrive, privateDriveLoading);

    return (
      <DriveUnavailable
        subject={resource.subject}
        error={error}
        vault={vault}
      />
    );
  }

  const label = sameDrive(resource.subject, drive)
    ? driveDisplayName(undefined, resource.subject)
    : resource.subject;

  return (
    <ContainerWide>
      <Column>
        <h1>Could not open {label}</h1>
        <ErrorBlock error={error} />
        {/* A drive this device never held may be in the account's vault. */}
        {agent && <VaultRestoreAction subject={resource.subject} />}
        {resource.subject === baseURL && (
          <p>
            If you have not set up an identity on this server yet,{' '}
            <AtomicLink path={paths.onboarding}>create one here</AtomicLink>.
          </p>
        )}
        <Row>
          <Button
            onClick={() =>
              store.fetchResourceFromServer(resource.subject, {
                setLoading: true,
              })
            }
          >
            Retry
          </Button>
          {/* <Button
            title='Clear all local data & refresh page'
            onClick={clearAllLocalData}
          >
            Hard reset
          </Button> */}
          <Button
            onClick={() =>
              store.fetchResourceFromServer(resource.subject, {
                fromProxy: true,
                setLoading: true,
              })
            }
            title={`Fetches the URL from your current Atomic-Server (${store.getServerUrl()}), instead of from the actual URL itself. Can be useful if the URL is down, but the resource is cached in your server.`}
          >
            Use proxy
          </Button>
        </Row>
      </Column>
    </ContainerWide>
  );
}

export default ErrorPage;

export { ErrorBoundary } from '@tomic/resource-ui/components/ErrorBoundary';
