import { isRunningInTauri } from '../../helpers/tauri';
import { useEffect, useRef, useState, type JSX } from 'react';
import { toast } from 'react-hot-toast';
import { useStore } from '@tomic/react';
import { Button } from '../Button';
import { Column, Row } from '../Row';
import {
  AccountSignInPanel,
  AccountSignInViaBrowser,
} from '../../views/getting-started/AccountSignInPanel';
import { canHoldProviderCookie } from '../../helpers/managed/deviceLink';
import { noteManagedSessionChanged } from '../../helpers/managed/session';
import { useAccountState } from '../../hooks/useAccountState';
import { providerName } from '../../helpers/managed/product';
import { Details } from '@tomic/ui/components/Details';
import { AnotherSecretForm } from './AnotherSecretForm';
import { useConnectDeviceProps } from '../../hooks/useConnectDeviceProps';
import { ConnectDevice } from '../ConnectDevice';
import type { HeldIdentity, SaveWorkIntent } from './saveWorkDialogState';

/** How long to wait for the account to adopt this identity after sign-in. */
export const SAVE_ADOPT_TIMEOUT_MS = 20_000;

function Disclosure({ portalUrl }: { portalUrl: string }): JSX.Element {
  const host = new URL(portalUrl).host;

  return (
    <small data-testid='save-work-disclosure'>
      Your email and an encrypted backup of your identity go to {host}.
    </small>
  );
}

export function SaveWorkContent({
  portalUrl,
  intent = 'save',
  held,
  onRetryHeld,
  onDone,
}: {
  portalUrl: string | null;
  /** Opened to sign in to the account rather than to save a guest's work. */
  intent?: SaveWorkIntent;
  /** Set when the identity held here was tried and did not sign in. */
  held?: HeldIdentity;
  onRetryHeld?: () => void;
  onDone: () => void;
}): JSX.Element {
  const store = useStore();
  const connectDeviceProps = useConnectDeviceProps();
  const account = useAccountState();
  const { adopted, address } = account;
  // To sign in is to have a session. An account this device merely knows is
  // not that, and is why someone is here. To save is more than a session: the
  // account has this identity.
  const landed = intent === 'save' ? adopted : account.status === 'signed-in';
  const [signedIn, setSignedIn] = useState(false);
  // Bumped by Try again; each value is one wait for the account to adopt us.
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  const [otherWay, setOtherWay] = useState(false);

  // Pairing a device links this identity too, so close once that happens
  // while the dialog is open (not if it already was).
  const landedOnOpen = useRef(landed);

  useEffect(() => {
    if (signedIn || landed === landedOnOpen.current) return;

    if (landed) onDone();
  }, [signedIn, landed, onDone]);

  useEffect(() => {
    if (!signedIn || !landed) return;

    const email = address ?? 'your account';

    toast.success(
      intent === 'sign-in' ? `Signed in as ${email}` : `Saved as ${email}`,
    );
    onDone();
  }, [signedIn, landed, address, onDone, intent]);

  // Never wait silently: adoption runs in the identity gate against the
  // account server, so say so when it does not finish.
  useEffect(() => {
    if (!signedIn || landed) return;

    setTimedOut(false);
    const timer = window.setTimeout(
      () => setTimedOut(true),
      SAVE_ADOPT_TIMEOUT_MS,
    );

    return () => window.clearTimeout(timer);
  }, [signedIn, landed, attempt]);

  if (portalUrl && held === 'unavailable' && !signedIn && !otherWay) {
    const trying = account.status === 'checking';

    return (
      <Column gap='1rem'>
        <p role='alert' data-testid='sign-in-unavailable'>
          {`${providerName(portalUrl)} could not check your account, so you are not signed in yet. Check your connection and try again.`}
        </p>
        <Row>
          <Button onClick={onRetryHeld} disabled={trying}>
            {trying ? 'Trying again…' : 'Try again'}
          </Button>
          <Button subtle onClick={() => setOtherWay(true)}>
            Sign in another way
          </Button>
        </Row>
      </Column>
    );
  }

  const connect = <ConnectDevice {...connectDeviceProps} compact />;

  return (
    <Column gap='1rem'>
      {held === 'unlinked' && portalUrl && !signedIn && (
        <Column gap='0.5rem' data-testid='held-identity-unlinked'>
          <p>
            {`This app is open with your secret, but no ${providerName(portalUrl)} account recognises it yet. Sign in with a passkey, your email or Google.`}
          </p>
          <small>
            If your account keeps a backup of this same secret, or has no secret
            yet, the two are linked right after you sign in. If your account
            uses another secret, that stays as it is.
          </small>
        </Column>
      )}
      {intent === 'save' && (
        <p>
          {isRunningInTauri()
            ? "Only this device can open your work. Sign in or register with your email, or connect another device, so you can open it elsewhere and don't lose access."
            : "Only this browser can open your work. Sign in or register with your email, or connect another device, so you can open it elsewhere and don't lose access."}
        </p>
      )}
      {portalUrl &&
        (signedIn && timedOut ? (
          <Column gap='0.75rem'>
            <p role='alert' data-testid='save-work-failed'>
              You are signed in, but saving your work to your account did not
              finish. Check your connection and try again.
            </p>
            <Button
              data-testid='save-work-retry'
              onClick={() => {
                setTimedOut(false);
                setAttempt(n => n + 1);
                // Runs the identity check again.
                noteManagedSessionChanged();
              }}
            >
              Try again
            </Button>
          </Column>
        ) : signedIn ? (
          <p role='status' data-testid='save-work-linking'>
            Saving your work to your account…
          </p>
        ) : canHoldProviderCookie(portalUrl) ? (
          <AccountSignInPanel
            portalUrl={portalUrl}
            onSignedIn={() => setSignedIn(true)}
            agent={store.getAgent() ?? undefined}
            hideSecret={!!held}
          />
        ) : (
          <>
            <AccountSignInViaBrowser
              portalUrl={portalUrl}
              onSignedIn={() => setSignedIn(true)}
              // Only the apps can carry the account session from a secret
              // (as a token); a self-hosted browser origin cannot.
              offerSecret={isRunningInTauri() && !held}
            />
            <Disclosure portalUrl={portalUrl} />
          </>
        ))}
      {!signedIn &&
        (portalUrl ? (
          <Details title='Advanced' noIndent>
            <Column gap='1rem'>
              {held && (
                <AnotherSecretForm onSignedIn={() => setSignedIn(true)} />
              )}
              {connect}
            </Column>
          </Details>
        ) : (
          // Without an account service this is what the dialog is for.
          connect
        ))}
    </Column>
  );
}
