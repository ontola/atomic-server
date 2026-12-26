import { useEffect, useRef, useState } from 'react';
import { styled, useTheme } from 'styled-components';
import { AccountSignIn, EmailCodeForm } from '@tomic/service-ui';
import '@tomic/service-ui/styles.css';
import { PasskeyWaiting } from '../../components/PasskeyWaiting';
import { ServiceTheme } from '../../components/ServiceTheme';
import {
  BotCheckRequiredError,
  EmailCodeSpentError,
  emailSignInUrl,
  getAccountProviders,
  providerSignInUrl,
  sendAccountEmailLink,
  signInWithEmailCode,
  type AccountProviders,
  type SignInProvider,
} from '../../helpers/managed/accountProviders';
import { engageAccountService } from '../../helpers/managed/api';
import { PRODUCT_NAME, providerName } from '../../helpers/managed/product';
import { signInWithIdentity } from '../../helpers/managed/agentSession';
import { Agent } from '@tomic/lib';
import { sameAgent } from '../../helpers/managed/recovery';
import { accountSignInCopy } from './accountSignInCopy';
import { signInWithAccountPasskey } from '../../helpers/managed/accountPasskey';
import {
  getManagedAccount,
  hasFreshSignIn,
  noteManagedSessionChanged,
} from '../../helpers/managed/session';
import {
  deviceCanUsePasskeys,
  hasPasskeyApi,
} from '../../helpers/passkeySupport';
import {
  approvalUrl,
  awaitDeviceLink,
  newReturnVerifier,
  parseAccountReturn,
  redeemDeviceLink,
  requestDeviceLink,
  type LinkRequest,
} from '../../helpers/managed/deviceLink';
import { setAccountReturnHandler } from '../../helpers/deepLinkQueue';
import { openExternal } from '../../helpers/openExternal';
import { isRunningInTauri } from '../../helpers/tauri';
import { ErrorText } from './chrome';
import { asError } from '@tomic/react';

const EMAIL_POLL_MS = 2000;

/** undefined while the device is still being asked. */
function usePasskeysOnThisDevice(): boolean | undefined {
  const [usable, setUsable] = useState<boolean | undefined>(() =>
    hasPasskeyApi() ? undefined : false,
  );

  useEffect(() => {
    let active = true;

    void deviceCanUsePasskeys().then(result => {
      if (active) setUsable(result);
    });

    return () => {
      active = false;
    };
  }, []);

  return usable;
}

/**
 * Sign the account in with a pasted agent secret: the account the identity is
 * linked to, as on the portal. Null when signed in, otherwise what to tell.
 */
export async function signInAccountWithSecret(
  secret: string,
  /** The identity in use, when the service just said it knows no account for
   * it: asking again with the same secret changes nothing. */
  tried?: string,
): Promise<string | null> {
  let agent: Agent;

  try {
    agent = await Agent.fromSecret(secret.trim());
  } catch {
    return 'That is not an Atomic secret. Copy the whole secret and try again.';
  }

  if (tried && agent.subject && sameAgent(agent.subject, tried)) {
    return 'That is the secret this app is already open with. Sign in another way.';
  }

  const outcome = await signInWithIdentity(agent);

  if (outcome === 'signed-in') return null;

  return outcome === 'unlinked'
    ? `No ${PRODUCT_NAME} account uses this secret yet. Sign in another way.`
    : `${PRODUCT_NAME} could not check this secret. Check your connection and try again.`;
}

const NO_PROVIDERS: AccountProviders = {
  google: false,
  apple: false,
  github: false,
  microsoft: false,
  assisted_recovery: false,
};

/**
 * The account's ways in, the same component and the same options as the
 * portal's sign-in page: Google, Apple, GitHub, Microsoft, passkey, email link. `onSignedIn` runs once
 * this browser holds an account session, however it got one.
 */
type SignInPanelProps = {
  portalUrl: string;
  disabled?: boolean;
  onSignedIn: () => void;
  /** The address a cached backup names, so the email link is one tap. */
  initialEmail?: string;
  /** This screen already offers the backup's own passkey; a second passkey
   * button for the account would look like the same thing twice. */
  hidePasskey?: boolean;
  /** Leave out the secret: the one held here was tried already. */
  hideSecret?: boolean;
  /** Leave out "How safe is each option?", for a sign-in screen. */
  hideInfo?: boolean;
  /** The identity this browser holds. Sent with the email, so the account the
   * link creates is linked to it and a later sign-in finds the same identity. */
  agent?: Agent;
};

export function AccountSignInPanel({
  portalUrl,
  disabled,
  onSignedIn,
  initialEmail,
  hidePasskey,
  hideInfo,
  hideSecret,
  agent: holdingAgent,
}: SignInPanelProps) {
  const theme = useTheme();
  const [providers, setProviders] = useState<AccountProviders>(NO_PROVIDERS);
  const [email, setEmail] = useState(initialEmail ?? '');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  /** The portal page that mails the link after its bot check, when the
   * service wants one: it cannot be shown here. */
  const [botCheckUrl, setBotCheckUrl] = useState<string | null>(null);
  /** Goes with the code in the email that was sent; null when that has only a
   * link. In memory only: with the code it opens the account. */
  const [codeRequest, setCodeRequest] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  /** The code cannot be used anymore; the link in the email still may. */
  const [codeSpent, setCodeSpent] = useState(false);
  const [redeeming, setRedeeming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const passkeys = usePasskeysOnThisDevice();
  const signedIn = useRef(onSignedIn);
  /** The code and the poll for the link can both find the new session; only
   * the first one continues. */
  const continued = useRef(false);

  useEffect(() => {
    signedIn.current = onSignedIn;
  });

  useEffect(() => {
    let live = true;
    // Opening a sign-in is what first contacts the account service.
    engageAccountService(portalUrl);
    void getAccountProviders().then(p => live && setProviders(p));

    return () => {
      live = false;
    };
  }, [portalUrl]);

  const waiting = !!sentTo || !!botCheckUrl;

  // The email link opens on the portal, in another tab or on the phone that
  // got the mail. The shared cookie is how this page hears about it. A
  // session that was already here before the mail went out does not count:
  // when the service says it is not a fresh sign-in, the link has not been
  // opened yet, and continuing would retry with the session that was refused.
  useEffect(() => {
    if (!waiting) return;

    const timer = window.setInterval(() => {
      void getManagedAccount({ fresh: true })
        .catch(() => null)
        .then(account => {
          if (!hasFreshSignIn(account)) return;

          window.clearInterval(timer);

          if (continued.current) return;

          continued.current = true;
          noteManagedSessionChanged();
          signedIn.current();
        });
    }, EMAIL_POLL_MS);

    return () => window.clearInterval(timer);
  }, [waiting]);

  async function handlePasskey() {
    setBusy(true);
    setError(null);

    const outcome = await signInWithAccountPasskey(email).catch(
      (err: unknown) => asError(err),
    );
    setBusy(false);

    if (outcome instanceof Error) setError(outcome.message);
    else if (outcome) onSignedIn();
  }

  async function handleSecret(secret: string) {
    setBusy(true);
    setError(null);
    const refused = await signInAccountWithSecret(secret);
    setBusy(false);

    if (refused) setError(refused);
    else onSignedIn();
  }

  async function handleCode(code: string) {
    if (!codeRequest) return;

    setRedeeming(true);
    setCodeError(null);

    const refused = await signInWithEmailCode(codeRequest, code).then(
      () => null,
      (err: unknown) => asError(err),
    );
    setRedeeming(false);

    // The link was opened in the meantime.
    if (continued.current) return;

    if (refused) {
      setCodeError(refused.message);

      if (refused instanceof EmailCodeSpentError) {
        setCodeRequest(null);
        setCodeSpent(true);
      }

      return;
    }

    continued.current = true;
    signedIn.current();
  }

  function forgetSentEmail() {
    setSentTo(null);
    setBotCheckUrl(null);
    setCodeRequest(null);
    setCodeError(null);
    setCodeSpent(false);
  }

  async function sendEmail() {
    setSending(true);
    setError(null);

    const outcome = await sendAccountEmailLink(email, holdingAgent).catch(
      (err: unknown) => asError(err),
    );
    setSending(false);
    forgetSentEmail();
    continued.current = false;

    // Signing in there gives this browser the same session as the mailed
    // link does, and the identity held here stays: it is linked to the
    // account once the session is here (`IdentityReconcileGate`).
    if (outcome instanceof BotCheckRequiredError) {
      const url = emailSignInUrl(portalUrl, email);
      setBotCheckUrl(url);
      // May be blocked, this long after the press; the page keeps a link.
      void openExternal(url);

      return;
    }

    if (outcome instanceof Error) {
      setError(outcome.message);

      return;
    }

    // Local development hands the link out instead of mailing it, built on
    // the requesting origin; the mailed one always opens on the portal.
    if (outcome.magicLink) {
      const link = new URL(outcome.magicLink);
      window.open(
        new URL(link.pathname + link.search, portalUrl).toString(),
        '_blank',
        'noopener',
      );
    }

    setCodeRequest(outcome.codeRequest);
    setSentTo(email.trim());
  }

  const href = (provider: SignInProvider) =>
    providers[provider]
      ? providerSignInUrl(provider, portalUrl, window.location.href)
      : null;

  if (waiting) {
    return (
      <ServiceTheme>
        <div
          className='atomic-signin'
          data-signin-theme={theme.darkMode ? 'dark' : 'light'}
        >
          {botCheckUrl ? (
            <>
              <Sent role='status'>
                Finish signing in on the page that just opened. It checks that
                you are not a bot and then emails you a link. This page
                continues by itself.
              </Sent>
              <a
                className='atomic-signin-option'
                href={botCheckUrl}
                target='_blank'
                rel='noreferrer'
              >
                No new page? Open it here
              </a>
            </>
          ) : codeRequest ? (
            <>
              <Sent role='status'>
                We sent an email to <strong>{sentTo}</strong>. Open the link in
                it, or type the code here. The code works for 10 minutes.
              </Sent>
              <EmailCodeForm
                copy={{
                  label: 'Code from the email',
                  submit: 'Sign in',
                  submitting: 'Signing in',
                }}
                onSubmit={code => void handleCode(code)}
                busy={redeeming}
                error={codeError}
                autoFocus
              />
            </>
          ) : codeSpent ? (
            <>
              <ErrorText role='alert'>{codeError}</ErrorText>
              <button
                type='button'
                className='atomic-signin-submit'
                disabled={sending}
                onClick={() => void sendEmail()}
              >
                {sending ? 'Sending' : 'Send a new email'}
              </button>
            </>
          ) : (
            <Sent role='status'>
              We sent a link to <strong>{sentTo}</strong>. Open it, then come
              back here: this page continues by itself.
            </Sent>
          )}
          <button
            type='button'
            className='atomic-signin-link'
            disabled={redeeming}
            onClick={forgetSentEmail}
          >
            Back
          </button>
        </div>
      </ServiceTheme>
    );
  }

  return (
    <ServiceTheme>
      <AccountSignIn
        googleHref={href('google')}
        appleHref={href('apple')}
        githubHref={href('github')}
        microsoftHref={href('microsoft')}
        onPasskey={() => void handlePasskey()}
        onSecret={hideSecret ? undefined : secret => void handleSecret(secret)}
        copy={accountSignInCopy()}
        passkeySupported={passkeys === true && !hidePasskey}
        email={email}
        onEmailChange={setEmail}
        onSubmitEmail={e => {
          e.preventDefault();
          void sendEmail();
        }}
        busy={busy || disabled}
        sending={sending}
        theme={theme.darkMode ? 'dark' : 'light'}
        assistedRecovery={providers.assisted_recovery}
        showInfo={!hideInfo}
        notice={
          error ? (
            <ErrorText role='alert'>{error}</ErrorText>
          ) : busy ? (
            <PasskeyWaiting />
          ) : null
        }
      />
    </ServiceTheme>
  );
}

const Sent = styled.p`
  margin: 0;
  font-size: 0.9rem;
  color: ${p => p.theme.colors.textLight};
`;

/**
 * For an app that cannot hold the account cookie (the desktop and Android
 * apps, a self-hosted origin): the email link, and one button for every other
 * way in. Both open the portal in the system browser with a device-link code,
 * and this screen continues once the code is approved there.
 */
export function AccountSignInViaBrowser({
  portalUrl,
  disabled,
  onSignedIn,
  initialEmail,
  offerSecret,
}: Pick<
  SignInPanelProps,
  'portalUrl' | 'disabled' | 'onSignedIn' | 'initialEmail'
> & {
  /** Also offer "Sign in with secret", which stays inside the app. */
  offerSecret?: boolean;
}) {
  const theme = useTheme();
  const [email, setEmail] = useState(initialEmail ?? '');
  const [request, setRequest] = useState<LinkRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waiting = useRef<AbortController | null>(null);
  const signedIn = useRef(onSignedIn);
  /** The request in flight and, for an app the provider can send back to,
   * the verifier only this app holds. */
  const pending = useRef<{ request: LinkRequest; verifier?: string } | null>(
    null,
  );

  useEffect(() => {
    signedIn.current = onSignedIn;
  });

  useEffect(() => {
    let live = true;
    // Opening a sign-in is what first contacts the account service.
    engageAccountService(portalUrl);

    // Signed in in the browser, which sent the handoff back through
    // atomic://. Only this request's own handoff, redeemed with its verifier,
    // can finish it; anything else is ignored.
    const stopListening = setAccountReturnHandler(uri => {
      const back = parseAccountReturn(uri);
      const current = pending.current;

      if (!back || !current?.verifier) return;
      if (back.code !== current.request.user_code) return;

      void redeemDeviceLink(
        portalUrl,
        current.request.device_code,
        back.handoff,
        current.verifier,
      )
        .catch(() => false)
        .then(ok => {
          if (!ok || !live) return;

          pending.current = null;
          waiting.current?.abort();
          waiting.current = null;
          setRequest(null);
          signedIn.current();
        });
    });

    return () => {
      live = false;
      stopListening();
      waiting.current?.abort();
    };
  }, [portalUrl]);

  function wait(issued: LinkRequest) {
    if (waiting.current) return;

    const controller = new AbortController();
    waiting.current = controller;

    void awaitDeviceLink(portalUrl, issued, { signal: controller.signal })
      .catch(() => 'expired' as const)
      .then(outcome => {
        waiting.current = null;
        pending.current = null;
        setRequest(null);

        if (controller.signal.aborted) return;

        if (outcome === 'linked') signedIn.current();
        else setError('That sign-in expired. Pick an option to start again.');
      });
  }

  async function open(via?: 'email') {
    setBusy(true);
    setError(null);

    // The desktop and Android apps can be sent back to through atomic://,
    // so signing in there is enough; a browser app keeps the code.
    const sendBack = isRunningInTauri();
    const returnVerifier = sendBack ? newReturnVerifier() : undefined;
    const issued =
      request ??
      (await requestDeviceLink(
        portalUrl,
        undefined,
        returnVerifier?.challenge,
      ).catch((err: unknown) => asError(err)));
    setBusy(false);

    if (issued instanceof Error) {
      setError(
        issued instanceof TypeError
          ? 'Could not reach your account. Check your connection and try again.'
          : issued.message,
      );

      return;
    }

    if (!request) {
      pending.current = { request: issued, verifier: returnVerifier?.verifier };
    }

    setRequest(issued);
    const url = new URL(approvalUrl(portalUrl, issued.user_code));

    if (via) url.searchParams.set('via', via);

    if (pending.current?.verifier) url.searchParams.set('return', 'app');

    if (via === 'email' && email.trim()) {
      url.searchParams.set('email', email.trim());
    }

    await openExternal(url.toString());
    wait(issued);
  }

  return (
    <ServiceTheme>
      <AccountSignIn
        signInWith={{
          label: `Sign in with ${providerName(portalUrl)}`,
          onPress: () => void open(),
        }}
        onSecret={
          offerSecret
            ? secret => {
                setBusy(true);
                setError(null);
                void signInAccountWithSecret(secret).then(refused => {
                  setBusy(false);

                  if (refused) setError(refused);
                  else signedIn.current();
                });
              }
            : undefined
        }
        copy={accountSignInCopy()}
        email={email}
        onEmailChange={setEmail}
        onSubmitEmail={e => {
          e.preventDefault();
          void open('email');
        }}
        busy={busy || disabled}
        theme={theme.darkMode ? 'dark' : 'light'}
        showInfo={false}
        notice={
          error ? (
            <ErrorText role='alert'>{error}</ErrorText>
          ) : request ? (
            <Sent role='status' data-testid='link-user-code'>
              Finish in your browser, then approve the code{' '}
              <strong>{request.user_code}</strong>. This screen continues by
              itself.
            </Sent>
          ) : null
        }
      />
    </ServiceTheme>
  );
}
