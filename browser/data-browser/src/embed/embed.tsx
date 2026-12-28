/**
 * Entry of the Flutter app's embedded renderer: one resource, no chrome.
 *
 * The host app (Rust `atomic_lib`) is the only store: this page keeps no
 * database and opens no connection. It reads through a `NativeClientDb` and
 * signs through a `NativeCryptoProvider`, both over the host's channel. Outside
 * the app (a desktop browser, for development) a mock host answers instead.
 *
 * Host API, on `window.atomicEmbed`:
 *   show(subject, hint?)  render this resource
 *   open(subject, hint?)  same, replacing the current page in the history (a
 *                     pre-loaded page: back then leaves the resource)
 *                     `hint`: the titles the app already knows (the row's
 *                     title, the drive it was tapped in), so the header is
 *                     right from its first frame; the page posts `header`
 *                     once that frame is painted. `hint.task` is the task it
 *                     was opened for: its bar shows above the resource;
 *                     `hint.comment` the comment on it: the Comments panel
 *                     opens at it
 *   changed(subjects) these resources changed in the host's store
 *   flush(leaving?)   hand every pending edit to the host; resolves when done
 *   startWelcome(id, personalDrive)  the app's first run: build the Welcome
 *                     drive (answered as a `welcomeResult` message)
 *   startOnboarding() add the practice tasks to the personal drive (answered
 *                     as an `onboardingInstalled` message)
 *
 * Page mode: `embed.html?path=<route>` starts on one of the web app's own
 * pages (`actionPages.ts`). A `drive` in the route (`/app/my-tasks?drive=…`) is
 * the drive the app has open: a page that lists "this drive" has no other way
 * to know it.
 *
 * `back=1`: the app draws no bar of its own, so the page has the back arrow at
 * the left of its header (`EmbedBack.tsx`), and a page of the web app gets that
 * header too. A tap posts `back`, which the app answers with `back()`.
 *
 * Call mode: `embed.html?call=<meeting>` renders only the meeting's call
 * (`CallPage.tsx`); the page asks the app for one with `joinCall(meeting)` and
 * ends it with `leaveCall()` (`hostActions.ts`).
 *
 * Page to host, besides the store's calls: `openNative(classUrl, subject, title)`
 * (`hostActions.ts`) asks the app to show the chat of a meeting or chat room in
 * its own screen; the answer is whether it did. `opened(subject)` tells the app
 * the page settled on a resource, for its Recents.
 *
 * Saving: the store has no server, so its commits go to the host instead
 * (`commitTransport`): signed through the host, applied by `applyCommit`.
 * Reading: only from the host (`noServer`, `embedStore.ts`).
 */
import '../helpers/preloadLocale';
import { lazy, StrictMode, Suspense, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  type RouteComponent,
  useRouterState,
} from '@tanstack/react-router';
import {
  Client,
  enableLoro,
  StoreContext,
  type NativeChannel,
  type PresenceItem,
} from '@tomic/react';
import {
  enableEmbedBack,
  enableEmbedMode,
  setHostColorScheme,
  setHostInFront,
  type HostColorScheme,
} from '../helpers/embedMode';
import { Providers } from '../Providers';
import { ResourceContextMenu } from '../components/ResourceContextMenu';
import ResourcePage from '../views/ResourcePage';
import {
  BreadCrumbs,
  setCrumbHint,
  type CrumbHint,
} from '../components/BreadCrumbs';
import { CalculatedPageHeight } from '@tomic/ui/globalCssVars';
import { openShareDialog } from '../components/Share/shareDialogState';
import { TaskBar } from '../components/MyTasks/TaskBar';
import { constructURL } from '../helpers/navigation';
import { paths } from '../routes/paths';
import { goToFirstEntry } from './resetHistory';
import { actionPages, driveOfPath } from './actionPages';
import { readTaskDrives, TaskDrivesContext } from './taskDrives';
import { styled } from 'styled-components';
import {
  createFlutterHost,
  flutterChannel,
  lockFlutterChannel,
} from './flutterHost';
import { createMockHost } from './mockHost';
import { createFlush } from './flush';
import {
  adoptDriveOf,
  applyHostChanges,
  createEmbedStore,
  registerEmbedActions,
} from './embedStore';
import { installTouchGestures, setGestures } from './gestures';
import { closeAllOverlays, closeTopOverlay } from './overlayBack';
import {
  reportPresence,
  reportShown,
  setActionsHost,
  SHOW_SIDEBAR_ICONS_KEY,
} from './hostActions';
import { setLocalStorageValue } from '../hooks/useLocalStorage';
import {
  createPresenceBridge,
  relayLocalPresence,
  setHostFollow,
  setHostMeeting,
} from './presenceBridge';
import { useNativeChatRoom } from './useNativeChatRoom';
import { useShowComment } from './useShowComment';
import { embedTouchCss } from './touchStyle';
import { keepFieldInView } from './keepFieldInView';
import { EmbedMenu } from './EmbedMenu';
import { CallPage } from './CallPage';
import { EditLesson } from './EditLesson';
import {
  BACK_WIDTH,
  EmbedBack,
  hasBackArrow,
  HEADER_HEIGHT,
  reportHeader,
} from './EmbedBack';

enableEmbedMode();
registerEmbedActions();

// The app passes its light or dark mode in the URL (`?scheme=dark`), so the
// first frame is already in it: a page loaded ahead and shown later must not
// flash the other one before the app's `setColorScheme` arrives.
const startParams = new URLSearchParams(location.search);
const startScheme = startParams.get('scheme');

if (startScheme === 'dark' || startScheme === 'light') {
  setHostColorScheme(startScheme);
  document.documentElement.style.colorScheme = startScheme;
}

// "Show icons in the sidebar" is the app's setting (one value for the app's
// lists and this page): it passes it in the URL (`?sidebarIcons=0`) and updates
// it with `atomicEmbed.setSidebarIcons`. Written to the page's own storage so
// the settings page and the sidebar hook read it like the browser's setting.
function applyHostSidebarIcons(show: boolean): void {
  setLocalStorageValue(SHOW_SIDEBAR_ICONS_KEY, show);
}

const startSidebarIcons = new URLSearchParams(location.search).get(
  'sidebarIcons',
);

if (startSidebarIcons === '0' || startSidebarIcons === '1') {
  applyHostSidebarIcons(startSidebarIcons === '1');
}

// The drive the app has open, named in the route it starts on: the pages of the
// sidebar panels list it. A resource sets its own drive when it is shown
// (`adoptDriveOf`).
const startDrive = driveOfPath(startParams.get('path'));

if (startDrive) setLocalStorageValue('drive', startDrive);

// The app already lays the page out inside the system bars, but the web view
// still reports their size as `env(safe-area-inset-*)`, so the page would leave
// that room empty a second time (the canvas toolbar floated 50px above the
// bottom bar). Nothing here is edge to edge: the insets are zero.
const withoutInsets = (css: string) =>
  css.replace(/env\(\s*safe-area-inset-[a-z]+\s*(?:,[^)]*)?\)/g, '0px');
const insertRule = CSSStyleSheet.prototype.insertRule;

CSSStyleSheet.prototype.insertRule = function (rule, index) {
  return insertRule.call(this, withoutInsets(rule), index);
};

new MutationObserver(records => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node instanceof HTMLStyleElement && node.textContent) {
        node.textContent = withoutInsets(node.textContent);
      }
    }
  }
}).observe(document.head, { childList: true });

// The web app styles `::-webkit-scrollbar` for desktop, which makes the
// Android web view draw a classic scrollbar: a grey bar along the whole
// right edge that takes 9px of the page, always visible. A phone scrolls by
// touch, so the page shows none (as the app's native lists).
const noScrollbars = document.createElement('style');
noScrollbars.textContent = '::-webkit-scrollbar { display: none; }';
document.head.append(noScrollbars);

const touchStyle = document.createElement('style');
touchStyle.textContent = embedTouchCss;
document.head.append(touchStyle);

keepFieldInView();

declare global {
  interface Window {
    /** Set by the Flutter host: how the page calls Rust. */
    atomicHost?: NativeChannel;
    /** Flutter's `JavaScriptChannel`, when the page runs inside the app. */
    AtomicFlutter?: { postMessage(message: string): void };
    atomicEmbed?: {
      show(subject: string, hint?: CrumbHint): void;
      open(subject: string, hint?: CrumbHint): void;
      changed(subjects: string[]): void;
      /** The other sessions in `drive`, as the app's presence channel has
       * them (`presenceBridge.ts`). The whole list, every time. */
      presence(drive: string, items: PresenceItem[]): void;
      /** Who the app is following now (null: nobody); the app navigates. */
      setFollow(agent: string | null): void;
      /** The meeting this device leads on the page's drive (null: none); the
       * app keeps it. */
      setMeeting(meeting: string | null): void;
      /** `anchor`: the app's "more" button (right edge, top), in page px. */
      openMenu(anchor?: { x: number; y: number }): void;
      /** The app's native screen asks for its "more" menu over itself: this
       * page shows only the menu (and its dialogs) for `subject`, at the
       * anchor, and posts `menuState` when it is done (`menuOverlay.ts`). */
      showMenu(
        subject: string,
        anchor: { x: number; y: number },
        /** The Reassign dialog of a task instead of its menu. */
        reassign?: boolean,
      ): void;
      back(): boolean;
      /** A message to the app through the token-carrying channel. The app
       * drops messages without the token, so a script it injects into the
       * page (the reveal watcher) must post through this, never through
       * `window.AtomicFlutter` itself. */
      post(message: string): void;
      flush(leaving?: boolean): Promise<void>;
      setColorScheme(scheme: HostColorScheme | undefined): void;
      /** Whether this page is what the person looks at (`isInFront`). */
      setInFront(inFront: boolean): void;
      setSidebarIcons(show: boolean): void;
      /** Swipe-back needs of the page; the host hears changes. */
      setGestures(mode: 'default' | 'horizontal'): void;
      /** The app's AI chat (`?ai=1`): `aiCall(id, 'tools' | 'prompt' |
       * 'run' | 'changes' | 'accept' | 'revert', args)` answers with an
       * `aiResult` message (`aiTools.ts`). */
      aiCall(
        id: number,
        method: 'tools' | 'prompt' | 'run' | 'changes' | 'accept' | 'revert',
        args?: unknown[],
      ): void;
      /** The app's first run: builds the "Welcome to Atomic" drive for the
       * identity it just made; answers with a `welcomeResult` message
       * (`welcomeCall.ts`). */
      startWelcome(id: number, personalDrive: string): void;
      /** Adds the practice tasks for an account that has none; answers with
       * an `onboardingInstalled` message (`onboardingCall.ts`). */
      startOnboarding(): void;
    };
  }
}

// First, before anything reads `window.AtomicFlutter`: every message carries
// the app's token from here on.
lockFlutterChannel();

const channel: NativeChannel =
  window.atomicHost ??
  (flutterChannel()
    ? createFlutterHost(flutterChannel()!)
    : // `?host=memory`: a web demo's editor in an iframe keeps its documents
      // in the tab's sessionStorage (`mockHost.ts`).
      createMockHost(
        new URLSearchParams(location.search).get('host') === 'memory'
          ? sessionStorage
          : undefined,
      ));
// Only the app can open its own screens; the mock host answers nothing to that.
setActionsHost(window.atomicHost || window.AtomicFlutter ? channel : undefined);

const initialPath = startParams.get('path');
const [{ store, db }, taskDrives] = await Promise.all([
  createEmbedStore(channel),
  readTaskDrives(channel, initialPath),
]);

if (startDrive) store.setDrive(startDrive);

const flush = createFlush(store, db);

// Presence goes through the app, not a websocket: its list comes in with
// `atomicEmbed.presence`, and what the page writes to its own entry goes out.
const presenceBridge = createPresenceBridge(store);

// The call page (`?call=`) has no presence of its own to report.
if (
  (window.atomicHost || window.AtomicFlutter) &&
  !new URLSearchParams(location.search).has('call')
) {
  relayLocalPresence(store, reportPresence);
}

// The app going to the background, or the page being torn down: whatever is
// still in a debounce timer goes now. (Leaving a page, the app also asks for
// a flush itself and waits for it.)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void flush();
});
window.addEventListener('pagehide', () => void flush());

// The app's AI chat loads this page without a screen to use the web chat's
// tools (`?ai=1&drive=<subject>`).
const aiParams = new URLSearchParams(location.search);
const aiMode = aiParams.get('ai') === '1';
// The app's call page (`?call=<meeting subject>`): only that meeting's
// audio/video call, kept by the app across navigation (`CallPage.tsx`).
const callMeeting = aiParams.get('call') || undefined;
// The AI SDK and the web chat's tools are only for the app's AI chat: a lazy
// chunk keeps them out of the first resource's load.
const AiToolsHost = lazy(() =>
  import('./AiToolsHost').then(m => ({ default: m.AiToolsHost })),
);

const withBack = hasBackArrow(location.search);

if (withBack) enableEmbedBack();

/** The arrow is the root's, not a page's: it stays when a page fails. Not on
 * the menu over a native screen, nor on a page waiting for its resource. */
function PageBack() {
  const shown = useRouterState({
    select: ({ location: { pathname, search } }) => {
      const { subject, menu } = search as { subject?: string; menu?: string };

      return pathname !== paths.show || (!!subject && !menu);
    },
  });

  return shown ? <EmbedBack /> : null;
}

const rootRoute = createRootRoute({
  component: () => (
    <Providers>
      {aiMode && (
        <Suspense>
          <AiToolsHost drive={aiParams.get('drive') ?? undefined} />
        </Suspense>
      )}
      {withBack && <PageBack />}
      {callMeeting ? <CallPage meeting={callMeeting} /> : <Outlet />}
    </Providers>
  ),
});

const OuterHeight = 'var(--embed-outer-height)';

/** The page area as the layout computed it, before the header took its part. */
const ShowFrame = styled.div`
  display: contents;
  --embed-outer-height: ${CalculatedPageHeight.var()};
`;

const EmbedHeader = styled.header<{ $back: boolean }>`
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  height: ${HEADER_HEIGHT};
  box-sizing: border-box;
  padding-left: ${p => (p.$back ? BACK_WIDTH : 0)};
  background: ${p => p.theme.colors.bg};
  border-bottom: 1px solid ${p => p.theme.colors.bg2};

  & > nav {
    flex: 1;
  }
`;

/** The search of the show page: the resource, the task or comment it was
 * opened for, and whether that is to share it. */
const shown = (
  subject: string,
  { task, comment, share }: Pick<CrumbHint, 'task' | 'comment' | 'share'> = {},
) => ({
  subject,
  ...(task && Client.isValidSubject(task) ? { task } : {}),
  ...(comment ? { comment } : {}),
  ...(share ? { share: 'true' } : {}),
});

/** The whole page area for the resource: a locked page has no header. */
const FullHeight = styled.div`
  display: contents;
  ${CalculatedPageHeight.define(OuterHeight)}
`;

/**
 * `?lock=1`: the host shows this one resource as a screen of its own (an
 * editor inside another app). No
 * breadcrumbs or menu, and nothing inside the page leads away from it: a
 * link to another resource goes back to this one.
 */
const lockedTo = (() => {
  const params = new URLSearchParams(location.search);

  return params.get('lock') === '1' ? (params.get('subject') ?? '') : '';
})();

/** Gives the page (whose `main` scrolls) the height left under the header. */
const BelowHeader = styled.div`
  display: contents;
  ${CalculatedPageHeight.define(`calc(${OuterHeight} - ${HEADER_HEIGHT})`)}
`;

const showRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/app/show',
  validateSearch: (
    search,
  ): {
    subject: string;
    task?: string;
    comment?: string;
    share?: string;
    menu?: string;
    reassign?: boolean;
    x?: number;
    y?: number;
  } => ({
    ...shown((search.subject as string) ?? '', search),
    // Only the menu of the subject over a native screen (`showMenu`).
    ...(search.menu === undefined
      ? {}
      : {
          menu: String(search.menu),
          reassign: !!search.reassign,
          x: Number(search.x),
          y: Number(search.y),
        }),
  }),
  component: function Show() {
    // The app's route tree types this path without the menu's keys.
    const search = showRoute.useSearch() as {
      subject: string;
      task?: string;
      comment?: string;
      share?: string;
      menu?: string;
      reassign?: boolean;
      x?: number;
      y?: number;
    };
    const { subject, task, comment, share, menu, reassign, x, y } = search;

    // The app's native "more" button opens the same menu as the web navbar's.
    const [menuId, setMenuId] = useState(0);
    const [menuAnchor, setMenuAnchor] = useState({
      x: 16,
      y: window.innerHeight,
    });

    useEffect(() => {
      const open = (e: Event) => {
        const at = (e as CustomEvent<{ x: number; y: number } | undefined>)
          .detail;

        setMenuAnchor(at ?? { x: 16, y: window.innerHeight });
        setMenuId(id => id + 1);
      };

      window.addEventListener('atomic-embed-menu', open);

      return () => window.removeEventListener('atomic-embed-menu', open);
    }, []);

    // A chat room or meeting is the app's native screen when it has one.
    useNativeChatRoom(menu ? '' : subject, () => {
      if (history.canGoBack()) history.back();
    });

    // A resource reached inside the page (a folder's child, a link, one just
    // created) goes into the app's Recents like one opened from the app.
    useEffect(() => {
      if (menu) return;

      reportShown(subject);

      return () => reportShown(undefined);
    }, [subject, menu]);

    // The drive first: the rows of a table are asked of the host's per-drive
    // index, and a list built before the drive is known stays empty.
    const [driveOf, setDriveOf] = useState<string>();

    useEffect(() => {
      let live = true;

      void adoptDriveOf(store, subject).then(() => {
        if (live) setDriveOf(subject);
      });

      return () => {
        live = false;
      };
    }, [subject]);

    useEffect(() => {
      if (!share || driveOf !== subject) return;

      openShareDialog(subject);
      // Once: coming back to this entry is not asking to share again.
      void router.navigate({
        to: '/app/show',
        search: shown(subject, { task }),
        replace: true,
      });
    }, [share, subject, task, driveOf]);

    useShowComment(comment, driveOf === subject, () => {
      // Once, as the Share dialog.
      void router.navigate({
        to: '/app/show',
        search: shown(subject, { task }),
        replace: true,
      });
    });

    // The header is the page's from its first frame (the app covers only
    // what is under it until the resource shows): the app is told once it is
    // painted.
    useEffect(() => {
      if (menu || !subject) return;

      return reportHeader(subject);
    }, [subject, menu]);

    // A locked page stays on its resource.
    const strayed = !!lockedTo && subject !== lockedTo;

    useEffect(() => {
      if (strayed) {
        void router.navigate({
          to: '/app/show',
          search: { subject: lockedTo },
          replace: true,
        });
      }
    }, [strayed]);

    if (!subject || strayed || (menu && driveOf !== subject)) {
      return null;
    }

    if (lockedTo) {
      return (
        <ShowFrame>
          <FullHeight>
            {driveOf === subject && (
              <ResourcePage key={subject} subject={subject} />
            )}
          </FullHeight>
        </ShowFrame>
      );
    }

    if (menu) {
      return (
        <EmbedMenu
          key={menu}
          subject={subject}
          id={menu}
          reassign={reassign}
          anchor={{ x: x ?? 16, y: y ?? window.innerHeight }}
        />
      );
    }

    return (
      <ShowFrame>
        <EmbedHeader $back={withBack}>
          <BreadCrumbs
            subject={subject}
            onNavigate={target =>
              void router.navigate({
                to: '/app/show',
                search: { subject: target },
              })
            }
          />
        </EmbedHeader>
        <EditLesson key={`${subject} ${task}`} document={subject} task={task} />
        <BelowHeader>
          {driveOf === subject && (
            <ResourcePage
              key={subject}
              subject={subject}
              header={
                task && (
                  <TaskBar
                    key={task}
                    subject={task}
                    target={subject}
                    onClose={() =>
                      void router.navigate({
                        to: '/app/show',
                        search: { subject },
                        replace: true,
                      })
                    }
                  />
                )
              }
            />
          )}
        </BelowHeader>
        {menuId > 0 && (
          <ResourceContextMenu
            key={menuId}
            subject={subject}
            isMainMenu
            anchorPoint={menuAnchor}
          />
        )}
      </ShowFrame>
    );
  },
});

/** The pages the resource menu leads to: the web app's own route components,
 * mounted under this root (they are made for the app's root, which the embed
 * does not use). */
const actionRoutes = actionPages.map(([path, source]) => {
  const Page = source.options.component as RouteComponent;

  /** The page under the row of its back arrow. */
  function PageBelowBack() {
    useEffect(() => reportHeader(), []);

    return (
      <ShowFrame>
        <EmbedHeader $back />
        <BelowHeader>
          <Page />
        </BelowHeader>
      </ShowFrame>
    );
  }

  return createRoute({
    getParentRoute: () => rootRoute,
    path: path as string,
    validateSearch: source.options.validateSearch,
    component: withBack ? PageBelowBack : Page,
    // Opening a task adopts its own drive. Back must restore the phone's
    // selection before a new task can be created from the list.
    onEnter: () => {
      if (path === paths.myTasks && taskDrives) {
        setLocalStorageValue('drive', taskDrives[0] ?? '');
      }
    },
  });
});

// The titles the app knows of the first resource (`hint`, as `open` gets
// them), so its header is right from the first frame.
let startHint: CrumbHint | undefined;

try {
  const params = new URLSearchParams(location.search);
  const first = params.get('subject');
  const hint = params.get('hint');

  if (first && hint) {
    startHint = JSON.parse(hint) as CrumbHint;
    setCrumbHint(first, startHint);
  }
} catch {
  // A hint that does not parse only costs the first frame's titles.
}

const history = createMemoryHistory({
  initialEntries: [
    // The app opens a page of its own (notifications, settings) with `path`.
    initialPath ??
      constructURL(
        paths.show,
        shown(startParams.get('subject') ?? '', startHint),
      ),
  ],
});

const router = createRouter({
  routeTree: rootRoute.addChildren([showRoute, ...actionRoutes]),
  history,
});

window.atomicEmbed = {
  post(message) {
    flutterChannel()?.postMessage(message);
  },
  show(subject, hint) {
    closeAllOverlays();
    setCrumbHint(subject, hint);
    void router.navigate({
      to: '/app/show',
      search: shown(subject, hint),
    });
  },
  open(subject, hint) {
    closeAllOverlays();
    setCrumbHint(subject, hint);
    // The warm-up showed other resources here (`show`); none of them is a
    // place back goes to.
    goToFirstEntry(history);
    void router.navigate({
      to: '/app/show',
      search: shown(subject, hint),
      replace: true,
    });
  },
  changed(subjects) {
    void applyHostChanges(store, db, subjects);
  },
  presence(drive, items) {
    presenceBridge.feed(drive, Array.isArray(items) ? items : []);
  },
  setFollow(agent) {
    setHostFollow(agent);
  },
  setMeeting(meeting) {
    setHostMeeting(meeting);
  },
  /** One step back in the page's own history; false when there is none. */
  back() {
    // An open overlay (the meeting chat) goes first.
    if (closeTopOverlay()) {
      return true;
    }

    if (!history.canGoBack()) {
      return false;
    }

    history.back();

    return true;
  },
  /** The app's own light/dark mode; "Auto" in the settings follows it. */
  setColorScheme(scheme) {
    setHostColorScheme(scheme);
  },
  setInFront(inFront) {
    setHostInFront(!!inFront);
  },
  setSidebarIcons(show) {
    applyHostSidebarIcons(!!show);
  },
  setGestures,
  aiCall(id, method, args) {
    void import('./aiTools').then(({ aiCall }) =>
      aiCall(m => flutterChannel()?.postMessage(m), id, method, args),
    );
  },
  startWelcome(id, personalDrive) {
    void import('./welcomeCall').then(({ welcomeCall }) =>
      welcomeCall(
        {
          store,
          flush: () => flush(),
          post: m => flutterChannel()?.postMessage(m),
        },
        id,
        personalDrive,
      ),
    );
  },
  startOnboarding() {
    void import('./onboardingCall').then(({ onboardingCall }) =>
      onboardingCall({
        store,
        flush: () => flush(),
        post: m => flutterChannel()?.postMessage(m),
      }),
    );
  },
  openMenu(anchor) {
    window.dispatchEvent(
      new CustomEvent('atomic-embed-menu', { detail: anchor }),
    );
  },
  showMenu(subject, anchor, reassign) {
    goToFirstEntry(history);
    void router.navigate({
      to: '/app/show',
      search: {
        subject,
        menu: String(Date.now()),
        reassign,
        x: anchor.x,
        y: anchor.y,
      } as { subject: string },
      replace: true,
    });
  },
  /** Every pending edit handed to the host. `leaving`: the page is about to
   * close, so an edit in progress (a focused field) ends first. */
  flush(leaving = false) {
    return flush({ leaving });
  },
};

installTouchGestures();

function start() {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <StoreContext.Provider value={store}>
        <TaskDrivesContext.Provider value={taskDrives}>
          <RouterProvider router={router} />
        </TaskDrivesContext.Provider>
      </StoreContext.Provider>
    </StrictMode>,
  );

  // Tells the host the page is up, so it can keep one loaded and hidden and
  // show a resource in it with `open(subject)` instead of loading a page.
  flutterChannel()?.postMessage(JSON.stringify({ method: 'ready' }));
}

// Documents, tables and canvases are Loro CRDTs. The module goes first: a
// document read before it was there opened as an empty editor, on a page that
// was not loaded ahead. No top-level `await`: its chunk waits for this module.
void enableLoro()
  .catch(e => console.warn('Loro failed to load', e))
  .then(start);
