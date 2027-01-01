import { LauncherRunListener } from './LauncherBridge';
import { AppVerifierProvider } from '@chunks/AppPage/AppVerifierContext';
import { AppSetupProvider } from './AppSetup/AppSetupProvider';
import * as React from 'react';
import { type JSX, lazy, Suspense, useEffect, useMemo, useRef } from 'react';
import { styled, type DefaultTheme } from 'styled-components';

import { OnboardingFeedback } from './OnboardingFeedback';
import { SideBar } from './SideBar';
import { SkipNav } from './SkipNav';
import { ShareDialogHost } from './Share/ShareDialogHost';
import { DeleteQuestionHost } from './DeleteQuestion/DeleteQuestionHost';
import { AssignDialogHost } from './Assign/AssignDialogHost';
import { SaveWorkDialogHost } from './SaveWork/SaveWorkDialog';
import { TaskGuideHost } from './MyTasks/TaskGuideHost';
import { CalculatedPageHeight } from '@tomic/ui/globalCssVars';
import { AISidebarContextProvider } from './AI/AISidebarContext';
import { AISidebarContainer } from './AI/AISidebarContainer';
import { RightPanelProvider } from './RightPanel/RightPanelContext';
import { useKeepMainRoom } from './RightPanel/useKeepMainRoom';
import { CommentsPanelContainer } from './CommentsPanel/CommentsPanelContainer';
import { FollowSessionPanelContainer } from './Presence/FollowSessionPanelContainer';
import { MeetingMessageToaster } from './Presence/MeetingMessageToaster';
import { DesktopUpdateNotice } from './Notifications/DesktopUpdateNotice';
import { MessageNotifier } from './Notifications/MessageNotifier';
import { ResourceContextMenuHost } from './ResourceContextMenu';
import { HideInPrint } from '@tomic/ui/components/HideInPrint';
import { MAIN_CONTAINER } from '@tomic/ui/helpers/containers';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import { useResource } from '@tomic/react';
import NavBarContent from './NavBar';
import { useLocation } from '@tanstack/react-router';
import { useSettings } from '../helpers/AppSettings';
import { ChromeTheme } from '../styling';
import { paths, pathNames } from '../routes/paths';
import { useRootWelcomeLayout } from '../context/RootWelcomeLayoutContext';
import { isHostedDistribution } from '../helpers/managedServer';
import {
  hasOverlayTitleBar,
  hasWindowControls,
  isRunningInTauri,
  useWindowControlsInset,
  WINDOW_CONTROLS_WIDTH,
} from '../helpers/tauri';
import { isEmbedded } from '../helpers/embedMode';
import { MeetingChatOverlay } from '../embed/MeetingChatOverlay';

interface NavWrapperProps {
  children: React.ReactNode;
}

const AISidebarMemo = React.memo(AISidebarContainer);
const CommentsPanelMemo = React.memo(CommentsPanelContainer);
const FollowSessionPanelMemo = React.memo(FollowSessionPanelContainer);

/** Wraps the entire app and adds a navbar at the top or bottom */
export function NavWrapper({ children }: NavWrapperProps): JSX.Element {
  const { navbarTop, agent, drive } = useSettings();
  const { rootWelcomeChromeHidden } = useRootWelcomeLayout();
  const [subject] = useCurrentSubject();
  const { pathname, searchStr } = useLocation();

  const onboardingOrChild =
    pathname === paths.onboarding ||
    pathname.startsWith(`${paths.onboarding}/`);
  const welcomeOrChild =
    pathname === paths.welcome || pathname.startsWith(`${paths.welcome}/`);
  // The hosted product has no signed-out mode: the sidebar's "new user /
  // sign in" affordances next to a spinner or an error read as a broken
  // account rather than as a page for a visitor. Until an identity is
  // loaded, whatever is on screen (a loading state, a sign-in guard, a
  // public share) stands on its own. A self-hosted node keeps its chrome
  // for anonymous browsing.
  const signedOutHosted = isHostedDistribution() && !agent;
  // The Flutter app's embedded renderer shows the page alone.
  const embedded = isEmbedded();
  // The desktop launcher window shows the search palette and nothing else, and
  // must not repeat what the main window already does (notifications, update
  // notice, the Cmd+K handler).
  const launcher = pathname === paths.launcher;
  const hideGlobalChrome =
    embedded ||
    launcher ||
    rootWelcomeChromeHidden ||
    onboardingOrChild ||
    welcomeOrChild ||
    pathname === paths.newDrive ||
    pathname === `${pathNames.app}${pathNames.invite}` ||
    signedOutHosted;

  const search = useMemo(() => new URLSearchParams(searchStr), [searchStr]);

  const contextualSubject = useMemo(
    () =>
      subject ||
      search.get('parentSubject') ||
      search.get('parent') ||
      search.get('newSubject') ||
      undefined,
    [subject, search],
  );

  const contentRef = useRef<HTMLDivElement>(null);

  return (
    <RightPanelProvider
      scope={JSON.stringify([agent?.subject, drive, hideGlobalChrome])}
      undecidedScope={JSON.stringify([agent?.subject, '', hideGlobalChrome])}
    >
      <AISidebarContextProvider>
        <AppVerifierProvider>
          <AppSetupProvider>
            {!hideGlobalChrome && <SkipNav />}
            {/* The single app-wide resource context menu (right-click). Mounted here
             * so its actions have the AI-sidebar, dialog, and router contexts. */}
            <ResourceContextMenuHost />
            <KeepMainRoom mainRef={contentRef} />
            {/* Toasts new meeting messages when the meeting panel isn't open. */}
            {!hideGlobalChrome && <MeetingMessageToaster />}
            {/* New chat messages, comments and replies: toast or OS notification. */}
            {!launcher && <MessageNotifier />}
            {/* The desktop app has a newer version: offer the restart. */}
            {!launcher && <DesktopUpdateNotice />}
            {!hideGlobalChrome && (
              <TopBar subject={contextualSubject} top={navbarTop} />
            )}
            <SideBarWrapper
              top={navbarTop}
              fullViewportContent={hideGlobalChrome}
              // The Windows window buttons (WindowControls.tsx) still sit at
              // the top right, so keep their strip free of page content.
              $windowStrip={
                hideGlobalChrome && !launcher && hasWindowControls()
              }
            >
              {!hideGlobalChrome && <SideBar />}
              <Content ref={contentRef}>{children}</Content>
              {!hideGlobalChrome && (
                <HideInPrint>
                  <CommentsPanelMemo />
                  <FollowSessionPanelMemo />
                  <AISidebarMemo />
                </HideInPrint>
              )}
              {/* The app's resource page has no side panels except comments,
               * which open over the page (a narrow screen overlays them), and
               * a meeting's chat, full screen. The AI chat is the app's own
               * native one. */}
              {embedded && (
                <HideInPrint>
                  <CommentsPanelMemo />
                  <MeetingChatOverlay />
                </HideInPrint>
              )}
            </SideBarWrapper>
            {hideGlobalChrome && !embedded && !launcher && (
              <OnboardingFeedback />
            )}
            {!launcher && <LazyOverlayContainer />}
            {/* Runs what the desktop launcher picked from the app menu; here
             * because its items need the AI-sidebar and dialog contexts. */}
            {!launcher && <LauncherRunListener />}
            <ShareDialogHost />
            {/* Not in the mobile app: the assistant's page is never shown there,
             * so a question would wait forever. */}
            {!embedded && <DeleteQuestionHost />}
            <AssignDialogHost />
            <SaveWorkDialogHost />
            <TaskGuideHost />
          </AppSetupProvider>
        </AppVerifierProvider>
      </AISidebarContextProvider>
    </RightPanelProvider>
  );
}

// The palette (and its search, preview and cross-drive code) loads on its own:
// the embed and the first paint of the app don't need it. Preloaded on idle so
// the first Cmd+K opens at once; one opened before it mounts is picked up from
// `getOverlay`.
const loadOverlayContainer = () => import('./OverlayContainer');
const OverlayContainer = lazy(() =>
  loadOverlayContainer().then(m => ({ default: m.OverlayContainer })),
);

function LazyOverlayContainer(): JSX.Element {
  useEffect(() => {
    const idle =
      window.requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 2000));

    idle(() => void loadOverlayContainer());
  }, []);

  return (
    <Suspense fallback={null}>
      <OverlayContainer />
    </Suspense>
  );
}

interface ContentProps {}

/** Closes a side panel when the page between them gets too narrow. A child
 *  of RightPanelProvider, whose state it reads. */
function KeepMainRoom({
  mainRef,
}: {
  mainRef: React.RefObject<HTMLDivElement | null>;
}): null {
  useKeepMainRoom(mainRef);

  return null;
}

const Content = styled.div<ContentProps>`
  /* Keep page-local drag overlays below sibling sidebars, including docked
     panels which do not need their own elevated z-index. */
  isolation: isolate;
  display: block;
  flex: 1;
  container: ${MAIN_CONTAINER} / inline-size;
`;

/** Persistently shown navigation bar */
const TopBar = React.memo(function TopBar({
  subject,
  top,
}: {
  subject: string | undefined;
  top: boolean;
}): JSX.Element {
  const resource = useResource(subject);
  const controlsInset = useWindowControlsInset();

  return (
    <ChromeTheme>
      <NavBarStyled
        aria-label='navigation'
        top={top}
        $inset={controlsInset}
        $windowControls={hasWindowControls()}
        data-tauri-drag-region={hasOverlayTitleBar() ? 'deep' : undefined}
      >
        <NavBarContent resource={resource} />
      </NavBarStyled>
    </ChromeTheme>
  );
});

const NavBarStyled = styled.div<{
  top: boolean;
  $inset: boolean;
  $windowControls: boolean;
}>`
  position: fixed;
  ${p => (p.top ? 'top: 0;' : 'bottom: 0;')}
  left: 0;
  right: 0;
  z-index: ${p => p.theme.zIndex.sidebar};
  height: ${p => p.theme.heights.breadCrumbBar};
  display: flex;
  background-color: ${props => props.theme.colors.bg};
  border-${p => (p.top ? 'bottom' : 'top')}: solid 1px ${props => props.theme.colors.bg2};
  container-name: nav-bar;
  container-type: inline-size;
  /* Room for the macOS window controls that sit over this bar. */
  ${p => (p.top && p.$inset ? 'padding-left: 4.75rem;' : '')}
  /* And for the Windows ones at the other end (WindowControls.tsx). */
  ${p =>
    p.top && p.$windowControls
      ? `padding-right: ${WINDOW_CONTROLS_WIDTH}px;`
      : ''}

  @media print {
    display: none;
  }
`;

/** What the bars above and below the page take off its height. With the navbar
 *  at the bottom, the Windows title bar still needs its strip at the top. Pages
 *  without any bars keep only that strip. */
const barsHeight = (p: {
  top: boolean;
  fullViewportContent?: boolean;
  theme: DefaultTheme;
}) =>
  !p.top && !p.fullViewportContent && hasWindowControls()
    ? `2 * ${p.theme.heights.breadCrumbBar}`
    : p.theme.heights.breadCrumbBar;

/** The page is there at once, without fading in. */
const startsShown = () => isRunningInTauri() || isEmbedded();

const SideBarWrapper = styled.div<{
  top: boolean;
  fullViewportContent?: boolean;
  $windowStrip?: boolean;
}>`
  /* Subtract the on-screen keyboard (see useKeyboardInset). On Android the
     webview is covered by the keyboard rather than resized for it, so 100dvh
     stays full-screen; the browser then reveals a focused field by scrolling
     the visual viewport, which drags this fixed element — and the top bar
     above it — off the top of the screen. Shrinking instead means the field is
     already visible and nothing scrolls. */
  ${p =>
    p.fullViewportContent && !p.$windowStrip
      ? CalculatedPageHeight.define(
          'min(calc(100dvh - var(--keyboard-inset, 0px)), var(--visible-viewport-height, 100dvh))',
        )
      : CalculatedPageHeight.define(
          `min(calc(100dvh - ${barsHeight(p)} - var(--keyboard-inset, 0px)), calc(var(--visible-viewport-height, 100dvh) - ${barsHeight(p)}))`,
        )}
  display: flex;
  height: ${CalculatedPageHeight.var()};
  position: fixed;
  ${p => {
    if (p.fullViewportContent) {
      return `top: ${p.$windowStrip ? p.theme.heights.breadCrumbBar : '0px'};`;
    }

    return `top: ${p.top || hasWindowControls() ? p.theme.heights.breadCrumbBar : '0px'};`;
  }}
  left: 0;
  right: 0;

  opacity: 1;
  /* Not in the Flutter app either: it covers the page until there is content,
     and a fade after that shows an empty page without its back arrow. */
  transition: ${() => (startsShown() ? 'none' : 'opacity 0.3s ease-out')};
  @starting-style {
    opacity: ${() => (startsShown() ? 1 : 0)};
  }

  @media print {
    height: auto;
    ${CalculatedPageHeight.define('auto')}
    position: static;
    display: block;
  }
`;
