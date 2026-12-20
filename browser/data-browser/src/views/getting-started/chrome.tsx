// The shared visual chrome of the full-screen onboarding surfaces: the
// welcome/sign-in flow, the invite page and the post-sign-in
// "connect a device" screen. Lives apart from GettingStartedFlow so a step it
// renders can use the chrome without importing its parent.

import { useEffect, useState, type ComponentProps } from 'react';
import { hasOpfs, useStore } from '@tomic/react';
import {
  checkOnboardingStorage,
  onboardingStorageMode,
  ownStorageErrors,
} from '../../helpers/onboardingStorage';
import { getLocalServerOrigin, isRunningInTauri } from '../../helpers/tauri';
import { newIdentityIsUnhosted } from '../../helpers/startLocalIdentity';
import { useSettings } from '../../helpers/AppSettings';
import { openExternal } from '../../helpers/openExternal';
import { DESKTOP_DOWNLOAD_URL } from '../../components/Logo';
import { HostingHint } from '../../components/HostingHint';
import { styled, css } from 'styled-components';
import { Button } from '@tomic/ui/components/Button';
import { Spinner } from '../../components/Spinner';
import { holdBootSplash } from '../../helpers/bootSplash';
import { isEmbedded } from '../../helpers/embedMode';
import '@tomic/service-ui/background.css';

type ShellProps = ComponentProps<'div'> & {
  /**
   * Offered on the card for a browser without local storage: signing in to
   * drives that a server hosts still works there. Opens the content anyway.
   */
  onSignIn?: () => void;
};

export function Shell({ children, onSignIn, ...props }: ShellProps) {
  const store = useStore();
  const { agent } = useSettings();
  const native = isRunningInTauri();
  const [signingIn, setSigningIn] = useState(false);
  const mode = onboardingStorageMode({
    native,
    opfs: hasOpfs(),
    unhosted: newIdentityIsUnhosted(store),
    signedIn: !!agent || signingIn,
  });
  const [state, setState] = useState<'checking' | 'ready' | 'failed'>(
    'checking',
  );
  // This card explains a storage failure, so no toast should repeat it.
  useEffect(ownStorageErrors, []);
  useEffect(() => {
    // Without OPFS there is no local database to wait for.
    if (mode !== 'check') return;

    let active = true;
    void checkOnboardingStorage(
      store,
      native ? getLocalServerOrigin() : undefined,
    ).then(
      () => {
        if (active) setState('ready');
      },
      () => {
        if (active) setState('failed');
      },
    );

    return () => {
      active = false;
    };
  }, [mode, native, store]);

  const ready =
    mode === 'server-only' || (mode === 'check' && state === 'ready');

  return (
    <ShellSurface {...props}>
      {ready ? (
        children
      ) : mode === 'no-local-storage' ? (
        <StorageNotice
          data-testid='no-local-storage'
          title='This browser can’t store data on this device'
        >
          <CardSubtitle>
            Drives without a server are kept in your browser, and this browser
            has no storage for them. Use another browser, such as Chrome,
            Firefox, Safari or Edge, or the desktop app.
          </CardSubtitle>
          {onSignIn ? (
            <CardSubtitle>
              If your drives are on a server, you can sign in here.
            </CardSubtitle>
          ) : null}
          <ButtonStack>
            <PillButton onClick={() => void openExternal(DESKTOP_DOWNLOAD_URL)}>
              Get the desktop app
            </PillButton>
            {onSignIn ? (
              <PillButton
                subtle
                onClick={() => {
                  setSigningIn(true);
                  onSignIn();
                }}
              >
                Sign in
              </PillButton>
            ) : null}
          </ButtonStack>
          <HostingHint reason='no-local-storage' />
        </StorageNotice>
      ) : state === 'checking' ? (
        <MarkLoading caption='Checking local storage…' holdSplash />
      ) : (
        <StorageNotice
          title={
            native
              ? 'The local node could not start'
              : 'This browser could not open local storage'
          }
        >
          <CardSubtitle>
            {native
              ? 'AtomicServer stores this app’s data in its embedded node. Quit other AtomicServer processes using the same data directory or port 9883, then reopen the app.'
              : 'Open this link in a non-private browser window and allow this site to store data. If you are already in a regular window, close other tabs for this site and try again.'}
          </CardSubtitle>
          <ButtonStack>
            <PillButton onClick={() => window.location.reload()}>
              Reload and try again
            </PillButton>
          </ButtonStack>
        </StorageNotice>
      )}
    </ShellSurface>
  );
}

/** Why the onboarding cannot go on: the mark standing still, then the words. */
function StorageNotice({
  title,
  children,
  ...props
}: ComponentProps<'div'> & { title: string }) {
  return (
    <Landing {...props}>
      <StillMark>
        <Spinner size='5rem' />
      </StillMark>
      <CardTitle>{title}</CardTitle>
      {children}
    </Landing>
  );
}

/**
 * The boot splash inside the app: the orbiting mark and one muted caption,
 * the mark at the middle of the page and the caption hanging below it, as in
 * index.html. With `holdSplash` the splash itself stays up while this is
 * mounted, so a start shows one loader; this only shows once the splash has
 * gone (a later visit, or a wait longer than the splash's limit).
 */
export function MarkLoading({
  caption,
  holdSplash = false,
}: {
  caption: string;
  holdSplash?: boolean;
}) {
  useEffect(() => (holdSplash ? holdBootSplash() : undefined), [holdSplash]);

  return (
    <Landing
      role='status'
      aria-live='polite'
      aria-busy='true'
      // Shell pads 4rem more below than above; this puts the mark back at
      // the middle of the page, where the splash drew it.
      style={isEmbedded() ? undefined : { translate: '0 2rem' }}
    >
      <Glow>
        <Spinner size='min(8rem, 36vw)' />
      </Glow>
      <LoadingCaption>{caption}</LoadingCaption>
    </Landing>
  );
}

const ShellSurface = styled.div.attrs(({ theme }) => ({
  // The app's web view has the app's plain surface, not the gradient + grid.
  className: isEmbedded() ? undefined : 'atomic-product-background',
  'data-product-theme': theme.darkMode ? 'dark' : 'light',
}))`
  /* A concrete viewport height (not 100%): nothing in the html/body/#root
     chain sets a height, so 100% would collapse to content height and,
     because body is overflow:hidden, tall content (the welcome pitch on a
     phone) gets clipped with no way to scroll to the buttons. 100dvh tracks
     the visible viewport (excludes mobile browser UI), giving overflow-y a
     real height to scroll within.

     Minus the on-screen keyboard (see useKeyboardInset), which Android lets
     cover the webview rather than resizing it for. Shrinking the box means the
     content re-flows into what's still visible — and overflow-y takes over
     once it no longer fits — instead of sitting behind the keys. */
  height: calc(100dvh - var(--keyboard-inset, 0px));
  transition: height 150ms ease-out;

  @media (prefers-reduced-motion: reduce) {
    transition: none;
  }
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  /* Every onboarding step begins at the top; short forms must not float
     halfway down the viewport. Leave room to scroll the last action above
     the shared fixed Feedback control. */
  & > * {
    margin-block: 0;
  }
  /* The Android (Tauri) webview draws edge-to-edge under the system status
     and navigation bars — 100dvh includes those strips, so centered content
     ends up half-hidden behind the nav bar (the welcome buttons were
     unreachable on a phone). The safe-area insets (needs viewport-fit=cover,
     set in index.html) pad the content back into the visible region. */
  padding: ${p =>
    isEmbedded()
      ? // The app's web view: the page fills the pane, no margin around it.
        `0 ${p.theme.size(4)} ${p.theme.size(4)}`
      : `calc(1.5rem + env(safe-area-inset-top, 0px)) ${p.theme.size(5)}
    calc(5.5rem + env(safe-area-inset-bottom, 0px))`};
  ${p => isEmbedded() && `background: ${p.theme.colors.bg};`}
  box-sizing: border-box;
`;

const cardSurface = css`
  box-sizing: border-box;
  width: 100%;
  margin-inline: auto;
  padding: ${p => p.theme.size(7)};
  border-radius: ${p => p.theme.radius};
  border: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => p.theme.colors.bg1};
  box-shadow: ${p => p.theme.boxShadowSoft};
  backdrop-filter: blur(10px);
`;

export const Card = styled.div`
  ${cardSurface}
  max-width: 26.5rem;
`;

export const CardTitle = styled.h2`
  margin: 0 0 ${p => p.theme.size(6)} 0;
  font-size: 1.4rem;
  font-weight: 700;
  line-height: 1.25;
  text-align: center;
`;

export const CardSubtitle = styled.p`
  margin: 0 0 ${p => p.theme.size(2)} 0;
  font-size: 0.95rem;
  color: ${p => p.theme.colors.textLight};
  text-align: center;
`;

export const CardError = styled.p`
  margin: ${p => p.theme.size(4)} 0 0 0;
  font-size: 0.9rem;
  color: ${p => p.theme.colors.alert};
`;

/**
 * The full-screen landings (welcome, a storage problem): one centred column
 * with the mark on top, no card. Auto margins rather than centring the Shell,
 * so a phone too short for it still scrolls from the top. Doubled specificity
 * beats Shell's top-aligning margin reset for its children.
 */
export const Landing = styled.div`
  && {
    margin-block: auto;
    position: relative;
  }
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: ${p => p.theme.size(4)};
  width: 100%;
  max-width: 24rem;
  margin-inline: auto;
  text-align: center;

  & > ${CardTitle} {
    margin: ${p => p.theme.size(4)} 0 0;
  }
`;

/** Hangs below the mark, so the mark alone is centred, where the splash
 *  draws it. */
const LoadingCaption = styled.p`
  position: absolute;
  top: calc(100% + 1.75rem);
  inset-inline: 0;
  margin: 0;
  font-size: 0.95rem;
  color: ${p => p.theme.colors.textLight};
`;

/** A soft cyan-to-blue halo behind the mark, as on the boot splash. */
export const Glow = styled.div`
  position: relative;
  display: grid;
  place-items: center;

  &::before {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    z-index: -1;
    width: 46rem;
    aspect-ratio: 1;
    translate: -50% -50%;
    pointer-events: none;
    --glow: ${p => (p.theme.darkMode ? 0.32 : 0.16)};
    background: radial-gradient(
      closest-side,
      rgb(1 236 255 / var(--glow)),
      rgb(34 16 255 / calc(var(--glow) * 0.55)) 45%,
      transparent 72%
    );
    filter: blur(30px);
    opacity: 0.55;
  }
`;

/** The mark at rest and dimmed: something stopped, nothing is loading. */
const StillMark = styled.div`
  opacity: 0.6;

  & * {
    animation: none !important;
  }
`;

export const ButtonStack = styled.div`
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  width: 100%;
  max-width: 17rem;
  margin-top: ${p => p.theme.size(5)};
`;

/** The landing's actions: an ink pill, or an outlined one when `subtle`. */
export const PillButton = styled(Button)`
  && {
    min-height: 3rem;
    border-radius: 999px;
    font-weight: 600;
    --button-bg-color: ${p => (p.subtle ? 'transparent' : p.theme.colors.text)};
    --button-bg-color-hover: ${p =>
      p.subtle ? p.theme.colors.bg1 : p.theme.colors.text};
    --button-border-color: ${p =>
      p.subtle ? p.theme.colors.bg2 : p.theme.colors.text};
    --button-border-color-hover: ${p => p.theme.colors.textLight};
    --button-text-color: ${p =>
      p.subtle ? p.theme.colors.text : p.theme.colors.bg};
    --button-text-color-hover: var(--button-text-color);
  }
`;

export const CtaButton = styled(Button)`
  width: fit-content;
  min-width: 12.5rem;
  align-self: center;
  justify-content: center;
`;

export const OnboardingWrap = styled.div`
  width: 100%;
  max-width: 40rem;
  margin-inline: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
`;

export const OnboardingCard = styled.div`
  ${cardSurface}
  max-width: 36rem;
`;

export const FooterBar = styled.div`
  width: 100%;
  max-width: 36rem;
  margin-inline: auto;
  margin-top: ${p => p.theme.size(5)};
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: ${p => p.theme.size(4)};
`;

export const BackLabel = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 0.4em;
`;
