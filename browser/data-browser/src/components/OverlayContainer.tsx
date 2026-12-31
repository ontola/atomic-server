import {
  memo,
  useEffect,
  useRef,
  useState,
  type JSX,
  useMemo,
  useSyncExternalStore,
} from 'react';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useHotkeys } from 'react-hotkeys-hook';
import { styled, useTheme } from 'styled-components';
import { useLauncherRequest, useLauncherResults } from './useLauncherRequest';
import { LauncherResourcePreview } from './LauncherResourcePreview';
import type { LauncherRequest, LauncherRow } from '../launcherProtocol';
import { displayShortcut, shortcuts } from '../actions/shortcuts';
import { browserMenuHelp, listShortcutHelp } from '../actions/catalog';
import { matchActionsForPalette } from '../actions/matchActions';
import { usePaletteItems } from '../actions/usePaletteItems';
import type { MenuItemMinimial } from '@tomic/resource-ui/components/Dropdown/index';
import { resourceActions } from '../actions/resourceActions';
import { runAction } from '../actions/runAction';
import { useActionContext } from '../actions/useActionContext';
import type { ActionDefinition } from '../actions/types';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { useNewTask } from '../hooks/useNewTask';
import { constructOpenURL } from '../helpers/navigation';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { useTaskDetails } from '@tomic/resource-ui/hooks/useTaskDetails';
import { ResourceUsage } from '@tomic/resource-ui/components/ResourceUsage/index';
import {
  useServerSearch,
  useStore,
  ai,
  core,
  dataBrowser,
  useArray,
  useCanWrite,
  useResource,
  useResources,
  useString,
  useTitle,
  type Ai,
  type DataBrowser,
  aiChatsParent,
  type Resource,
  type Server,
  type Store,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { usePrivateDrive } from '../hooks/usePrivateDrive';
import { useQueryScopeHandler } from '../hooks/useQueryScope';
import { useQueryTitle } from '@tomic/resource-ui/hooks/useQueryTitle';
import { useStableSubjects } from '../hooks/useStableSubjects';
import { queryUrl } from '@tomic/resource-ui/helpers/queryUrl';
import { Column, Row } from '@tomic/ui/components/Row';
import { ErrorBoundary } from '../views/ErrorPage';
import { ErrorLook } from './ErrorLook';
import { useAllDrives } from '../hooks/useAllDrives';
import { useOtherDriveSearch } from '../hooks/useOtherDriveSearch';
import { useWaitingForHits } from '../hooks/useWaitingForHits';
import { driveDisplayName } from '../helpers/driveDisplayName';
import {
  mergeRecents,
  matchOtherDrive,
  mergeSearchHits,
  MAX_HITS_TOTAL,
  MAX_SEARCHED_DRIVES,
  otherDrives,
} from '../helpers/crossDriveSearch';

import { InlineFormattedResourceList } from '@tomic/resource-ui/components/InlineFormattedResourceList';
import {
  FaMagnifyingGlass,
  FaComments,
  FaListCheck,
  FaClockRotateLeft,
  FaHardDrive,
} from 'react-icons/fa6';
import { focusItem } from '../helpers/focusedItem';
import type { ChatMatch } from '../routes/Search/chatMatches';
import ResourceCard from '../views/Card/ResourceCard';
import ResourceRow from '@tomic/resource-ui/views/ResourceRow';
import { useSearchHits } from '../routes/Search/useSearchHits';
import { searchableTitle, searchTerms } from '../routes/Search/rankSearchHits';
import { distinctDrives } from '../helpers/driveSubjects';
import { lazyDriveSubjects } from '../helpers/lazyDriveSubjects';
import { ConversationIcon } from '../views/Conversation/ConversationIcon';
import { DEFAULT_AICHAT_NAME } from './AI/aiContstants';
import { setPendingFirstMessage } from '@chunks/AI/pendingFirstMessage';
import {
  closeOverlay,
  openSearchOverlay,
  openShortcutsOverlay,
  setOverlay,
  subscribeOverlay,
  getOverlay,
  pendingSearchOverlayQuery,
  pendingSearchOverlayScope,
} from './overlayState';
import {
  getRecentResources,
  getAllRecentResources,
  removeRecentResource,
} from '../helpers/recentResources';
import { useDocumentText } from '../hooks/useDocumentText';
import { getSearchResultHint } from '../helpers/searchResultHint';
import {
  LAUNCHER_SHOW_EVENT,
  launcherHandlers,
  type LauncherHandlers,
} from './LauncherBridge';

export { closeOverlay, openSearchOverlay, openShortcutsOverlay };

// ─── Backdrop + Panel ─────────────────────────────────────────────────────────

const OverlayBackdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 999;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(6px);
  animation: fadeIn 100ms ease-out;

  @keyframes fadeIn {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
`;

const OverlayPanel = styled.div<{ $fill?: boolean }>`
  position: fixed;
  top: 15vh;
  left: 50%;
  transform: translateX(-50%);
  z-index: 999;
  width: 100%;
  max-width: 30rem;
  height: 30rem;
  display: flex;
  flex-direction: column;
  background: ${p => p.theme.colors.bg};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: ${p => p.theme.radius};
  box-shadow: ${p => p.theme.boxShadow};
  animation: slideIn 100ms ease-out;
  overflow: visible;

  /* The launcher fills a transparent window. Keep the palette's own border
     and radius, clip its contents and let the window draw the shadow. */
  ${p =>
    p.$fill &&
    `
    inset: 0;
    transform: none;
    max-width: none;
    height: auto;
    overflow: hidden;
    box-shadow: none;
    animation: none;

    body:has(&) {
      background-color: transparent;
      transition: none;
    }
  `}

  @keyframes slideIn {
    from {
      transform: translate(-50%, -20px);
      opacity: 0;
    }
    to {
      transform: translate(-50%, 0);
      opacity: 1;
    }
  }
`;

const OverlayInputWrapper = styled.div`
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  color: ${p => p.theme.colors.textLight};
`;

const OverlayInput = styled.input`
  flex: 1;
  background: transparent;
  border: none;
  font-size: 1.125rem;
  color: ${p => p.theme.colors.text};
  outline: none;

  &::placeholder {
    color: ${p => p.theme.colors.textLight};
  }
`;

const ShortcutHint = styled.kbd`
  padding: 0.2rem 0.4rem;
  background: ${p => p.theme.colors.bg1};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: 0.25rem;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  cursor: pointer;
`;

const PanelContent = styled.div`
  flex: 1;
  overflow-y: auto;
  min-height: 0;
`;

const ResultsList = styled.div`
  display: flex;
  flex-direction: column;
`;

const ResultsArea = styled.div`
  flex: 1;
`;

const TagHeading = styled.span`
  color: ${p => p.theme.colors.textLight};
  font-weight: 600;
  font-size: 0.75rem;
  text-transform: uppercase;
`;

const FooterRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.75rem 1rem;
  border-top: 1px solid ${p => p.theme.colors.bg2};
  color: ${p => p.theme.colors.textLight};
  font-size: 0.75rem;
  background: ${p => p.theme.colors.bg};
  border-bottom-left-radius: inherit;
  border-bottom-right-radius: inherit;
`;

const FooterHints = styled.div`
  display: flex;
  gap: 1rem;

  kbd {
    background: ${p => p.theme.colors.bg1};
    border: 1px solid ${p => p.theme.colors.bg2};
    border-radius: 0.2rem;
    padding: 0.1rem 0.3rem;
    font-family: inherit;
  }
`;

const PreviewFloat = styled.div`
  position: absolute;
  top: 0;
  right: -1rem;
  transform: translateX(100%);
  z-index: 1000;
  width: 18rem;
  height: 30rem;
  overflow-y: auto;

  /* Panel (30rem) is centered, so the preview needs 32rem on each side of the
     viewport center. Hide it when it would be cut off by the screen edge. */
  @media (max-width: 66rem) {
    display: none;
  }
`;

const SectionHeading = styled.div`
  padding: 0.5rem 1rem 0.25rem;
  font-size: 0.7rem;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: ${p => p.theme.colors.textLight};
`;

const ActionRow = styled.button<{ $selected?: boolean }>`
  display: flex;
  align-items: center;
  width: 100%;
  gap: 0.75rem;
  padding: 0.65rem 1rem;
  border: none;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => (p.$selected ? p.theme.colors.bg1 : 'transparent')};
  color: ${p => p.theme.colors.text};
  font-size: 0.875rem;
  cursor: pointer;
  text-align: left;
  transition: background 80ms;

  &:hover {
    background: ${p => p.theme.colors.bg1};
  }

  svg {
    color: ${p => p.theme.colors.textLight};
    flex-shrink: 0;
  }

  span {
    flex: 1;
  }
`;

const ActionShortcut = styled.kbd`
  background: ${p => p.theme.colors.bg1};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: 0.2rem;
  padding: 0.1rem 0.3rem;
  font-size: 0.7rem;
  color: ${p => p.theme.colors.textLight};
  font-family: inherit;
`;

const FallbackRow = styled.button<{ $selected?: boolean }>`
  display: flex;
  align-items: center;
  width: 100%;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  border: none;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => (p.$selected ? p.theme.colors.bg1 : 'transparent')};
  color: ${p => p.theme.colors.text};
  font-size: 0.875rem;
  cursor: pointer;
  text-align: left;
  transition: background 80ms;

  &:hover {
    background: ${p => p.theme.colors.bg1};
  }

  span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  svg {
    color: ${p => p.theme.colors.main};
    flex-shrink: 0;
  }
`;

// ─── Search Overlay ────────────────────────────────────────────────────────────

const tagTokenRegex = /\btag:([\w-]+)/g;

function parseSearchTags(
  query: string,
  tagResources: Map<string, { title: string }>,
): { searchQuery: string; tagSubjects: string[] } {
  const tagSubjects = new Set<string>();

  for (const match of query.matchAll(tagTokenRegex)) {
    const tagTitle = match[1].toLowerCase();

    for (const [subject, tag] of tagResources) {
      if (tag.title.toLowerCase() === tagTitle) {
        tagSubjects.add(subject);
        break;
      }
    }
  }

  return {
    searchQuery: query.replace(tagTokenRegex, '').trim(),
    tagSubjects: [...tagSubjects],
  };
}

type PaletteFallback = {
  kind: 'fallback';
  id: 'ai' | 'task' | 'older';
  title: string;
  icon: string;
};

type PaletteRow =
  | { kind: 'action'; action: ActionDefinition }
  | { kind: 'place'; item: MenuItemMinimial }
  | { kind: 'result'; subject: string }
  | PaletteFallback;

function paletteKey(row: PaletteRow) {
  if (row.kind === 'result') return row.subject;
  if (row.kind === 'action') return 'action:' + row.action.id;
  if (row.kind === 'place') return 'place:' + row.item.id;

  return row.id;
}

const handleStartAIChat = async (
  q: string,
  s: Store,
  d: string,
  n: (url: string) => void,
): Promise<void> => {
  const chatResource = await s.newResource<Ai.AiChat>({
    parent: await aiChatsParent(s, d),
    isA: ai.classes.aiChat,
    propVals: {
      [core.properties.name]: DEFAULT_AICHAT_NAME,
    },
  });

  await chatResource.save();

  // The chat has no messages yet, so the query can't be attached to one
  // until AIChatPage mounts — hand it off via the pending-first-message
  // map instead of (incorrectly) using it as the chat's title.
  const trimmed = q.trim();

  if (trimmed) {
    setPendingFirstMessage(chatResource.subject, trimmed);
  }

  n(constructOpenURL(chatResource.subject));
};

/** A chat found by one of its messages opens at that message. */
function openChatHit(chat: ChatMatch | undefined) {
  if (chat?.hit) focusItem(chat.hit.id);
}

/** Both palettes subscribe to the main window's store and use the same
 * ranking, actions, chat matches and recent resources. */
function usePaletteResults(
  query: string,
  scope: string | undefined,
  launcher: boolean,
) {
  const { drive, setDrive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const store = useStore();
  const [pageSubject] = useCurrentSubject();
  const currentSubject = launcher ? undefined : pageSubject;
  const actionCtx = useActionContext(currentSubject ?? '');
  const driveResource = useResource<Server.Drive>(drive);
  const canWrite = useCanWrite(driveResource);
  const newTask = useNewTask();
  const [driveTags] = useArray(driveResource, dataBrowser.properties.tagList);
  const tagResources = useResources(driveTags);

  const { searchQuery, tagSubjects } = useMemo(
    () => parseSearchTags(query, tagResources),
    [query, tagResources],
  );
  const filters: Record<string, string[]> =
    tagSubjects.length > 0
      ? { [dataBrowser.properties.tags]: tagSubjects }
      : {};
  const filterIsEmpty = Object.keys(filters).length === 0;
  const tags = tagSubjects;

  // Both desktop palettes can search the node in one pass. A browser
  // database also covers local-only drives, so keep its broader local scope.
  const acrossDrives = !scope && filterIsEmpty;
  const allDrivesEqual = !!launcher && acrossDrives;
  const { drives: allDrives, catalogName } = useAllDrives();
  const otherDriveList = otherDrives(
    drive,
    allDrives,
    allDrivesEqual ? Infinity : undefined,
  );
  const combined =
    acrossDrives &&
    drive &&
    otherDriveList.length > 0 &&
    !store.getClientDb() &&
    store.serverConnected &&
    !store.isUnhostedDrive(drive)
      ? [
          drive,
          ...otherDriveList
            .filter(other => !store.isUnhostedDrive(other))
            .slice(0, MAX_SEARCHED_DRIVES),
        ]
      : undefined;
  const {
    results: driveResults,
    error,
    loading: driveLoading,
  } = useServerSearch(searchQuery, {
    debounce: 0,
    resetOnChange: true,
    parents: combined ?? (scope || drive),
    include: true,
    filters,
    limit: combined ? MAX_HITS_TOTAL : 10,
    allowEmptyQuery: !filterIsEmpty,
  });

  const { hits: otherHits, loading: otherLoading } = useOtherDriveSearch(
    searchQuery,
    otherDriveList,
    acrossDrives && !combined,
  );
  const hits = combined
    ? driveResults
    : mergeSearchHits(driveResults, otherHits, { total: Infinity });
  const driveOf = new Map<string, string>();

  // Keep the in-app tie break for equally relevant titles. A single
  // combined response can interleave drives in the index's own order.
  if (combined && !allDrivesEqual) {
    for (const subject of hits) {
      const other = matchOtherDrive(
        store.driveOfSubject(subject),
        otherDriveList,
      );
      if (other) driveOf.set(subject, other);
    }
  }

  const indexed = driveOf.size
    ? [...hits].sort((a, b) => Number(driveOf.has(a)) - Number(driveOf.has(b)))
    : hits;

  // The index of a drive does not always return the drive itself, so also
  // look through the names already known here. Drives are never fetched for it.
  const searchesDrives = acrossDrives && !!searchQuery;
  const knownDrives = useResources(
    useStableSubjects(
      searchesDrives
        ? lazyDriveSubjects(allDrives, {
            opened: false,
            isLocal: subject => store.isUnhostedDrive(subject),
            isLoaded: subject =>
              store.resources.has(store.normalizeSubject(subject)),
          })
        : [],
    ),
  );
  const driveNames = new Map<string, string>();

  if (searchesDrives) {
    const { matchesTitle } = searchTerms(searchQuery);

    for (const subject of allDrives) {
      const name =
        searchableTitle(knownDrives.get(subject)) ?? catalogName(subject);
      if (name && matchesTitle(name)) driveNames.set(subject, name);
    }
  }

  const results = driveNames.size
    ? distinctDrives([...indexed, ...driveNames.keys()])
    : indexed;

  // Nothing typed yet: offer what was opened recently, most recent first,
  // minus the page already open.
  const showRecent = !query.trim() && filterIsEmpty && !scope;
  const agentSubject = store.getAgent()?.subject;
  const recents = showRecent
    ? mergeRecents(
        // otherDriveList excludes this drive, even in the desktop launcher.
        { drive, subjects: getRecentResources(agentSubject, drive) },
        getAllRecentResources(agentSubject).filter(other =>
          otherDriveList.includes(other.drive),
        ),
      )
    : [];

  if (showRecent) {
    recents.forEach(recent => driveOf.set(recent.subject, recent.drive));
  }

  const candidates = showRecent
    ? recents
        .map(recent => recent.subject)
        .filter(subject => subject !== currentSubject)
    : results;
  const {
    listed: ranked,
    matchedTitles,
    resources,
    chatBySubject,
    gone,
    history,
    isDrive,
    isOtherDrive,
  } = useSearchHits(searchQuery, candidates, {
    drive,
    drives: allDrives,
    driveNames,
    includeChats: acrossDrives && !showRecent,
    limit: showRecent ? 8 : MAX_HITS_TOTAL,
  });
  const actionHits =
    currentSubject && !launcher
      ? matchActionsForPalette(query, resourceActions, actionCtx)
      : [];
  const placeHits = usePaletteItems(query);
  const commandCount = actionHits.length + placeHits.length;
  const title = query.trim();
  // Don't briefly replace the list with a partial command match (e.g.
  // "bu" while typing "budget"). Complete commands stay instant.
  const exactCommand =
    commandCount > 0 &&
    (placeHits.some(item => item.label.toLowerCase() === title.toLowerCase()) ||
      actionHits.some(
        action => action.label(actionCtx).toLowerCase() === title.toLowerCase(),
      ));
  const waiting = useWaitingForHits(
    JSON.stringify([query, drive, scope]),
    !showRecent &&
      !exactCommand &&
      (driveLoading || (otherLoading && !driveResults.length)),
    ranked.length > 0 || commandCount > 0,
  );
  const listed = waiting ? [] : ranked;
  const tasks = useTaskDetails(listed);
  const driveHits = new Set(driveResults);

  if (!showRecent) {
    for (const subject of listed) {
      if (!allDrivesEqual && driveHits.has(subject)) continue;

      // The launcher labels every row, the current drive's too.
      const found = matchOtherDrive(
        store.driveOfSubject(subject),
        allDrivesEqual ? [drive, ...otherDriveList] : otherDriveList,
      );

      if (found) driveOf.set(subject, found);
    }
  }

  const goneRecents = recents.filter(({ subject }) => gone.includes(subject));

  useEffect(() => {
    for (const recent of goneRecents) {
      removeRecentResource(agentSubject, recent.drive, recent.subject);
    }
  }, [agentSubject, goneRecents]);

  const fallbacks: PaletteFallback[] = [];

  if (title && !waiting && !listed.length) {
    if (privateDrive)
      fallbacks.push({
        kind: 'fallback',
        id: 'ai',
        title: `Start AI Chat with "${title}"`,
        icon: '✦',
      });
    if (!commandCount && canWrite && newTask)
      fallbacks.push({
        kind: 'fallback',
        id: 'task',
        title: `New task "${title}"`,
        icon: '☑',
      });
  }

  // The in-app palette stays open to read older chat pages. The launcher
  // hides on every pick, so it keeps to the most recent pages.
  if (title && !launcher && !waiting && history.more)
    fallbacks.unshift({
      kind: 'fallback',
      id: 'older',
      title: 'Search older AI chats',
      icon: '⟲',
    });

  /** What picking a result does besides opening its page. */
  function pickResult(subject: string) {
    openChatHit(chatBySubject.get(subject));
    // A drive becomes the current one, like in the drive switcher.
    if (isOtherDrive(subject)) setDrive(subject);
  }

  /** The name to show for a drive that is not loaded on this device. */
  function unloadedDriveName(subject: string) {
    return resources.get(subject)?.isReady()
      ? undefined
      : driveNames.get(subject);
  }

  async function openNamedTask(open: (path: string) => void) {
    if (!canWrite || !newTask || !title) return false;
    const subject = await newTask(title);
    if (!subject) return false;
    open(constructOpenURL(subject));

    return true;
  }

  const rows: PaletteRow[] = [
    ...actionHits.map(action => ({ kind: 'action' as const, action })),
    ...placeHits.map(item => ({ kind: 'place' as const, item })),
    ...listed.map(subject => ({ kind: 'result' as const, subject })),
    ...fallbacks,
  ];

  return {
    store,
    privateDrive,
    drive,
    driveOf,
    searchQuery,
    tags,
    error,
    actionCtx,
    actionHits,
    placeHits,
    commandCount,
    chatBySubject,
    matchedTitles,
    listed,
    showRecent,
    fallbacks,
    openNamedTask,
    pickResult,
    isDrive,
    isOtherDrive,
    unloadedDriveName,
    searchOlderChats: history.searchOlder,
    rows,
    waiting: waiting && !error,
    allDrivesEqual,
    resources,
    tasks,
  };
}

/** Only transfer display text and stable selection IDs to the floating
 * window. The original items and all action handlers stay here. */
function DesktopSearch({ request }: { request: LauncherRequest }) {
  const { query, revision, session } = request;
  const {
    store,
    privateDrive,
    driveOf,
    searchQuery,
    error,
    placeHits,
    chatBySubject,
    matchedTitles,
    listed,
    showRecent,
    fallbacks,
    openNamedTask,
    pickResult,
    isDrive,
    isOtherDrive,
    unloadedDriveName,
    waiting,
    resources,
    tasks,
  } = usePaletteResults(query, undefined, true);
  const {
    colors: { bg, bg1, bg2, text, textLight, main },
    radius,
  } = useTheme();
  const drives = useResources(
    useStableSubjects([...new Set(driveOf.values())]),
  );
  const rows: LauncherRow[] = placeHits.map((item, index) => ({
    id: 'place:' + item.id,
    title: item.label,
    kind: 'place',
    heading: index === 0 ? 'Actions' : undefined,
    icon: item.id.startsWith('app-new-') ? '+' : '→',
  }));

  for (const [index, subject] of listed.entries()) {
    const resource = resources.get(subject);
    const chat = chatBySubject.get(subject);
    const matchedTitle = matchedTitles.get(subject);
    const title =
      matchedTitle ||
      chat?.title ||
      unloadedDriveName(subject) ||
      resource?.title ||
      subject;
    const emoji = resource?.get(dataBrowser.properties.emoji);
    // A drive would name itself here.
    const host = isDrive(subject) ? undefined : driveOf.get(subject);
    const task = tasks.get(subject);
    const description =
      !matchedTitle &&
      searchQuery &&
      resource?.get(core.properties.description);
    const hint = chat?.hit
      ? getSearchResultHint(searchQuery, { message: chat.hit.text })
      : typeof description === 'string' &&
        description &&
        getSearchResultHint(searchQuery, { description });
    rows.push({
      id: subject,
      kind: 'result',
      title,
      icon:
        typeof emoji === 'string'
          ? emoji
          : chat?.kind === 'dm'
            ? '💬'
            : resource?.hasClasses(ai.classes.aiChat)
              ? '✦'
              : task
                ? task.done
                  ? '✓'
                  : '○'
                : '↗',
      heading: !showRecent && !index && rows.length ? 'Resources' : undefined,
      detail: hint ? hint.before + hint.match + hint.after : task?.text,
      drive: isOtherDrive(subject)
        ? 'Switch to this drive'
        : host
          ? driveDisplayName(drives.get(host)?.title, host)
          : undefined,
    });
  }

  rows.push(...fallbacks);

  useLauncherResults(
    request,
    {
      session,
      revision,
      rows,
      error: error?.message,
      theme: { bg, bg1, bg2, text, textLight, main, radius },
      placeholder: 'Search for resources...',
      recentLabel: 'Recently opened',
    },
    async id => {
      if (id === 'ai' && privateDrive) {
        await handleStartAIChat(
          query,
          store,
          privateDrive,
          launcherHandlers.open,
        );

        return;
      }

      const row = rows.find(item => item.id === id);
      if (row?.kind === 'fallback' && row.id === 'task') {
        // A failed pick must unlock the panel so the user can try again.
        if (!(await openNamedTask(launcherHandlers.open)))
          throw new Error('Could not add the task');
      } else if (row?.kind === 'place') launcherHandlers.run(row.id.slice(6));
      else if (row?.kind === 'result') {
        // This runs in the main window, which opens the chat at the hit.
        pickResult(row.id);
        launcherHandlers.open(constructOpenURL(row.id));
      } else throw new Error('This result is no longer available.');
    },
    waiting,
  );

  // Only preview a result the current search actually offered. In particular,
  // the launcher cannot request arbitrary subjects from the active store.
  const subject = request.preview;
  if (!subject || !request.selection || request.pick) return null;
  const chat = chatBySubject.get(subject);
  const resource = listed.includes(subject) && resources.get(subject);
  if (!resource || resource.loading || resource.error) return null;

  return (
    <LauncherResourcePreview
      key={subject}
      resource={resource}
      session={session}
      revision={revision}
      selection={request.selection}
      query={searchQuery}
      drive={driveOf.get(subject)}
      chat={chat?.kind}
    />
  );
}

// During a lookup, keep the previous list and preview mounted together.
// The parent disables interaction and holds no activatable stale rows.
const SearchFrame = memo(
  ({ children }: { children: React.ReactNode; waiting: boolean }) => (
    <>{children}</>
  ),
  (_, next) => next.waiting,
);

function SearchOverlay({
  launcher,
}: {
  /** Set in the desktop launcher window: results open in the main window. */
  launcher?: LauncherHandlers;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { scope: urlScope } = useQueryScopeHandler();
  // "Search children" opens this palette limited to one resource; the chip
  // under the input shows that and can lift it.
  const [scopeOverride, setScopeOverride] = useState<string | null>(
    () => pendingSearchOverlayScope() ?? null,
  );
  const scope = scopeOverride ?? urlScope;
  const routerNavigate = useNavigateWithTransition();
  const navigate = launcher ? launcher.open : routerNavigate;
  const close = launcher ? launcher.close : closeOverlay;
  const [confirmingAction, setConfirmingAction] = useState<ActionDefinition>();
  const resultsRef = useRef<HTMLDivElement | null>(null);

  const [query, setQuery] = useState(pendingSearchOverlayQuery);
  const [selectedKey, setSelectedKey] = useState<string>();

  const {
    store,
    privateDrive,
    drive,
    driveOf,
    searchQuery,
    tags,
    error,
    actionCtx,
    actionHits,
    placeHits,
    commandCount,
    chatBySubject,
    matchedTitles,
    listed,
    showRecent,
    fallbacks,
    openNamedTask,
    pickResult,
    isDrive,
    isOtherDrive,
    unloadedDriveName,
    searchOlderChats,
    rows,
    waiting,
    allDrivesEqual,
    tasks,
  } = usePaletteResults(query, scope, !!launcher);
  const totalItemCount = rows.length;
  // Keep the user's choice if a slower drive supplies a better match.
  const selectedIndex = Math.max(
    0,
    rows.findIndex(row => paletteKey(row) === selectedKey),
  );

  const setSelected = (index: number) => {
    const row = rows[index];
    if (row) setSelectedKey(paletteKey(row));
  };

  useEffect(() => {
    // The launcher autofocuses on mount, before its first visible frame.
    if (launcher) return;

    const timer = setTimeout(() => inputRef.current?.focus(), 50);

    return () => clearTimeout(timer);
  }, [launcher]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value);
    setSelectedKey(undefined);
  };

  const activateRow = async (row: PaletteRow | undefined): Promise<void> => {
    if (!row) {
      return;
    }

    if (row.kind === 'action') {
      if (row.action.danger && row.action.confirmation) {
        setConfirmingAction(row.action);

        return;
      }

      runAction(row.action, actionCtx);
      close();

      return;
    }

    if (row.kind === 'place') {
      // Places open dialogs and routes of the main window: the launcher only
      // names the item, the main window runs it.
      if (launcher) {
        launcher.run(row.item.id);

        return;
      }

      close();
      row.item.onClick();

      return;
    }

    if (row.kind === 'result') {
      pickResult(row.subject);
      navigate(constructOpenURL(row.subject));
      close();

      return;
    }

    if (row.id === 'older') {
      searchOlderChats();
      inputRef.current?.focus();

      return;
    }

    if (row.id === 'task') {
      if (!launcher) close();
      await openNamedTask(navigate);

      return;
    }

    if (privateDrive) {
      await handleStartAIChat(query, store, privateDrive, navigate);
      close();
    }
  };

  const handleKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (waiting && e.key !== 'Escape') return;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelected(Math.min(totalItemCount - 1, selectedIndex + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelected(Math.max(0, selectedIndex - 1));
        break;
      case 'Enter':
        // Shift+Enter belongs to the chat shortcut, even on a creation action.
        if (e.shiftKey || e.nativeEvent.isComposing || e.repeat) return;
        e.preventDefault();
        await activateRow(rows[selectedIndex]);
        break;
      case 'Escape':
        e.preventDefault();
        close();
        break;
    }
  };

  // Shift+Enter always starts an AI chat
  useHotkeys(
    'shift+enter',
    e => {
      e.preventDefault();

      if (!privateDrive) {
        return;
      }

      void (async () => {
        await handleStartAIChat(query, store, privateDrive, navigate);
        close();
      })();
    },
    { enableOnFormTags: ['INPUT'] },
    [query, store, privateDrive, navigate],
  );

  useEffect(() => {
    if (selectedIndex >= 0 && resultsRef.current) {
      const el = resultsRef.current.querySelector(
        `[data-index="${selectedIndex}"]`,
      ) as HTMLElement | null;
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [selectedIndex]);

  const selectedRow = rows[selectedIndex];

  return (
    <ErrorBoundary>
      <OverlayInputWrapper>
        <FaMagnifyingGlass size={16} />
        <OverlayInput
          ref={inputRef}
          autoFocus={!!launcher}
          value={query}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          placeholder='Search for resources...'
          autoComplete='off'
          autoCorrect='off'
          autoCapitalize='off'
          spellCheck={false}
        />
        <ShortcutHint onClick={close}>esc</ShortcutHint>
      </OverlayInputWrapper>

      {scope && (
        <ScopeChip data-testid='search-scope'>
          <SearchScope subject={scope} />
          <ScopeClear
            type='button'
            title='Search everywhere'
            aria-label='Search everywhere'
            onClick={() => {
              setScopeOverride('');
              inputRef.current?.focus();
            }}
          >
            ×
          </ScopeClear>
        </ScopeChip>
      )}
      <div style={{ display: 'contents' }} inert={waiting} aria-busy={waiting}>
        <SearchFrame
          key={JSON.stringify([drive, store.getAgent()?.subject, scope])}
          waiting={waiting}
        >
          {error && !commandCount && !listed.length ? (
            <ErrorLook style={{ padding: '1rem' }}>{error.message}</ErrorLook>
          ) : (
            <>
              {tags.length > 0 && (
                <Row
                  center
                  gap='1ch'
                  style={{
                    padding: '0.5rem 1rem',
                    borderBottom: '1px solid',
                    fontSize: '0.875rem',
                  }}
                >
                  <TagHeading>With Tags:</TagHeading>
                  <InlineFormattedResourceList subjects={tags} />
                </Row>
              )}

              <PanelContent>
                <ResultsList>
                  <ResultsArea ref={resultsRef}>
                    <Column gap='0'>
                      {commandCount > 0 && (
                        <SectionHeading>Actions</SectionHeading>
                      )}
                      {actionHits.map((action, index) => (
                        <ActionRow
                          key={action.id}
                          data-index={index}
                          data-testid={`palette-action-${action.id}`}
                          $selected={index === selectedIndex}
                          onClick={() => {
                            setSelected(index);
                            void activateRow({ kind: 'action', action });
                          }}
                        >
                          {action.icon?.(actionCtx)}
                          <span>{action.label(actionCtx)}</span>
                          {action.shortcut && (
                            <ActionShortcut>
                              {displayShortcut(action.shortcut)}
                            </ActionShortcut>
                          )}
                        </ActionRow>
                      ))}
                      {placeHits.map((item, placeIndex) => {
                        const index = actionHits.length + placeIndex;

                        return (
                          <ActionRow
                            key={item.id}
                            data-index={index}
                            data-testid={`palette-action-${item.id}`}
                            $selected={index === selectedIndex}
                            onClick={() => {
                              setSelected(index);
                              void activateRow({ kind: 'place', item });
                            }}
                          >
                            {item.icon}
                            <span>{item.label}</span>
                          </ActionRow>
                        );
                      })}
                      {error && <ErrorLook>{error.message}</ErrorLook>}
                      {showRecent && listed.length > 0 && (
                        <SectionHeading>Recently opened</SectionHeading>
                      )}
                      {!showRecent && listed.length > 0 && commandCount > 0 && (
                        <SectionHeading>Resources</SectionHeading>
                      )}
                      {listed.map((subject, resultIndex) => {
                        const index = commandCount + resultIndex;

                        return (
                          <ResultCard
                            key={subject}
                            query={searchQuery}
                            subject={subject}
                            matchedTitle={matchedTitles.get(subject)}
                            task={tasks.get(subject)?.text}
                            conversationTitle={
                              chatBySubject.get(subject)?.title
                            }
                            message={chatBySubject.get(subject)?.hit?.text}
                            unloadedDrive={unloadedDriveName(subject)}
                            switchesDrive={isOtherDrive(subject)}
                            otherDrive={
                              !isDrive(subject) &&
                              (allDrivesEqual || driveOf.get(subject) !== drive)
                                ? driveOf.get(subject)
                                : undefined
                            }
                            index={index}
                            selected={index === selectedIndex}
                            onSelect={() => {
                              setSelected(index);
                              void activateRow({ kind: 'result', subject });
                            }}
                          />
                        );
                      })}
                      {fallbacks.map((row, offset) => {
                        const index = commandCount + listed.length + offset;
                        const Icon =
                          row.id === 'task'
                            ? FaListCheck
                            : row.id === 'older'
                              ? FaClockRotateLeft
                              : FaComments;

                        return (
                          <FallbackRow
                            key={row.id}
                            data-search-fallback
                            data-index={index}
                            $selected={selectedIndex === index}
                            onClick={() => void activateRow(row)}
                          >
                            <Icon size={16} />
                            <span>{row.title}</span>
                          </FallbackRow>
                        );
                      })}
                    </Column>
                  </ResultsArea>
                </ResultsList>
              </PanelContent>

              <FooterRow>
                <FooterHints>
                  <span>
                    <kbd>↑</kbd> <kbd>↓</kbd> navigate
                  </span>
                  <span>
                    <kbd>↵</kbd> open / run
                  </span>
                  <span>
                    <kbd>⇧↵</kbd> chat
                  </span>
                  <span>
                    <kbd>esc</kbd> close
                  </span>
                </FooterHints>
                {!showRecent && listed.length > 0 && (
                  <span>
                    {plural(listed.length, ['# result', '# results'])}
                  </span>
                )}
              </FooterRow>
              {!launcher &&
                selectedRow?.kind === 'result' &&
                !unloadedDriveName(selectedRow.subject) && (
                  <PreviewFloat>
                    <CardPreview
                      subject={selectedRow.subject}
                      query={searchQuery}
                    />
                  </PreviewFloat>
                )}
            </>
          )}
        </SearchFrame>
      </div>
      <ConfirmationDialog
        title={confirmingAction?.confirmation?.title(actionCtx) ?? ''}
        show={confirmingAction !== undefined}
        bindShow={show => {
          if (!show) {
            setConfirmingAction(undefined);
          }
        }}
        theme={ConfirmationDialogTheme.Alert}
        confirmLabel={confirmingAction?.confirmation?.confirmLabel(actionCtx)}
        onConfirm={() => {
          if (confirmingAction) {
            runAction(confirmingAction, actionCtx);
            close();
          }
        }}
      >
        {confirmingAction?.id === 'delete' ? (
          <>
            <p>
              Are you sure you want to delete{' '}
              <ResourceInline subject={actionCtx.subject} />
            </p>
            <ResourceUsage resource={actionCtx.resource} />
          </>
        ) : (
          confirmingAction?.confirmation?.body(actionCtx)
        )}
      </ConfirmationDialog>
    </ErrorBoundary>
  );
}

function SearchScope({ subject }: { subject: string }) {
  const resource = useResource(subject);
  const queryTitle = useQueryTitle(resource);

  return <span>Searching in {queryTitle ?? resource.title}</span>;
}

interface ResultCardProps {
  subject: string;
  matchedTitle?: string;
  /** What a task shows under its title. */
  task?: string;
  /** The AI chat message that matched. */
  message?: string;
  conversationTitle?: string;
  /** Set when the result lives in another drive than the current one. */
  otherDrive?: string;
  /** The name of a drive that is not loaded on this device. */
  unloadedDrive?: string;
  /** Set on a drive other than the current one: picking it switches to it. */
  switchesDrive: boolean;
  query: string;
  index: number;
  selected: boolean;
  onSelect: () => void;
}

function CardPreview({ subject, query }: HintProps): JSX.Element {
  const [currentSubject] = useCurrentSubject();
  // Skip rendering the preview card if it's the same resource as the current page
  // to avoid duplicate view-transition-name conflicts.
  const skipCard = subject === currentSubject;

  return (
    <div
      style={{
        position: 'sticky',
        top: 0,
      }}
    >
      {skipCard ? null : <ResourceCard subject={subject} searchQuery={query} />}
    </div>
  );
}

const ResultRowWrapper = styled.div<{ $selected?: boolean }>`
  display: block;
  width: 100%;
  cursor: pointer;
  padding: 0.75rem 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => (p.$selected ? p.theme.colors.bg1 : 'transparent')};
  transition: background 80ms;
`;

const ResultHintLine = styled.div`
  margin-top: 0.35rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.75rem;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;

  strong {
    color: ${p => p.theme.colors.text};
    font-weight: 600;
  }

  mark {
    border-radius: 0.15rem;
    background: ${p => p.theme.colors.main}22;
    color: inherit;
    font-weight: 600;
  }
`;

type HintProps = { subject: string; query: string };

function SearchResultHint({
  matchedTitle,
  message,
  ...props
}: HintProps & { matchedTitle?: string; message?: string }) {
  if (!props.query.trim() || queryUrl(props.subject)) return null;
  if (message) return <HintLine query={props.query} message={message} />;
  if (matchedTitle)
    return <HintLine query={props.query} title={matchedTitle} />;

  return <MatchHint {...props} />;
}

function MatchHint({ subject, query }: HintProps): JSX.Element | null {
  const resource = useResource(subject) as Resource<
    DataBrowser.DocumentV2 | DataBrowser.Meeting
  >;
  const [title] = useTitle(resource);
  const [description] = useString(resource, core.properties.description);
  const fields = { query, title, description };

  if (
    resource.hasClasses(dataBrowser.classes.documentV2) ||
    resource.hasClasses(dataBrowser.classes.meeting)
  )
    return <DocumentHint resource={resource} {...fields} />;

  return <HintLine {...fields} />;
}

interface HintFields {
  query: string;
  message?: string;
  title?: string;
  description?: string;
  document?: string | null;
}

function DocumentHint({
  resource,
  ...fields
}: HintFields & {
  resource: Resource<DataBrowser.DocumentV2 | DataBrowser.Meeting>;
}) {
  const document = useDocumentText(resource);

  return <HintLine {...fields} document={document} />;
}

function HintLine({
  query,
  message,
  title,
  description,
  document,
}: HintFields) {
  const hint = useMemo(
    () => getSearchResultHint(query, { message, title, description, document }),
    [query, message, title, description, document],
  );

  if (!hint) {
    return null;
  }

  return (
    <ResultHintLine data-testid='search-result-hint'>
      <strong>{hint.label}:</strong> {hint.before}
      <mark>{hint.match}</mark>
      {hint.after}
    </ResultHintLine>
  );
}

function DriveName({ drive }: { drive: string }): JSX.Element {
  const resource = useResource(drive);
  const [name] = useString(resource, core.properties.name);

  return (
    <ResultHintLine data-testid='search-result-drive'>
      {driveDisplayName(name, drive)}
    </ResultHintLine>
  );
}

const ResultCard: React.FC<ResultCardProps> = ({
  subject,
  matchedTitle,
  task,
  message,
  conversationTitle,
  otherDrive,
  unloadedDrive,
  switchesDrive,
  query,
  index,
  selected,
  onSelect,
}) => (
  <ResultRowWrapper data-index={index} onClick={onSelect} $selected={selected}>
    {unloadedDrive ? (
      <Row center gap='0.5rem'>
        <FaHardDrive size='0.875em' />
        <b>{unloadedDrive}</b>
      </Row>
    ) : (
      <ResourceRow
        subject={subject}
        clickable
        label={conversationTitle}
        glyph={conversationTitle && <MemberIcon subject={subject} />}
      />
    )}
    {task && (
      <ResultHintLine data-testid='search-result-task'>{task}</ResultHintLine>
    )}
    {!conversationTitle && !(task && matchedTitle) && (
      <SearchResultHint
        subject={subject}
        query={query}
        matchedTitle={matchedTitle}
        message={message}
      />
    )}
    {otherDrive && <DriveName drive={otherDrive} />}
    {switchesDrive && (
      <ResultHintLine data-testid='search-result-switch-drive'>
        Switch to this drive
      </ResultHintLine>
    )}
  </ResultRowWrapper>
);

function MemberIcon({ subject }: { subject: string }) {
  const resource = useResource(subject);

  return <ConversationIcon resource={resource} />;
}

// ─── Shortcuts Overlay ────────────────────────────────────────────────────────

const ShortcutRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.5rem 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  font-size: 0.875rem;

  &:last-child {
    border-bottom: none;
  }
`;

const ShortcutLabel = styled.span`
  color: ${p => p.theme.colors.text};
`;

const ShortcutKey = styled.kbd`
  background: ${p => p.theme.colors.bg1};
  border: 1px solid ${p => p.theme.colors.bg2};
  border-radius: 0.25rem;
  padding: 0.15rem 0.4rem;
  font-size: 0.75rem;
  color: ${p => p.theme.colors.textLight};
  font-family: inherit;
`;

function ShortcutsOverlay(): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 50);

    return () => clearTimeout(timer);
  }, []);

  const [query, setQuery] = useState('');

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeOverlay();
    }
  };

  // Rendered from the action registry so this overlay can't drift from
  // the actual bindings or the `/app/shortcuts` page.
  const shortcuts_list = [...listShortcutHelp(), browserMenuHelp()];

  const search = query.trim().toLowerCase();
  const visibleShortcuts = shortcuts_list.filter(
    ({ shortcut, label }) =>
      label.toLowerCase().includes(search) ||
      displayShortcut(shortcut).toLowerCase().includes(search),
  );

  return (
    <>
      <OverlayInputWrapper>
        <span style={{ fontSize: '0.9rem', color: 'textLight' }}>
          Keyboard shortcuts
        </span>
        <OverlayInput
          ref={inputRef}
          onKeyDown={handleKeyDown}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder='Filter shortcuts…'
          style={{ fontSize: '0.875rem' }}
        />
        <ShortcutHint onClick={closeOverlay}>esc</ShortcutHint>
      </OverlayInputWrapper>
      <ShortcutsList>
        {visibleShortcuts.map(({ id, shortcut, label }) => (
          <ShortcutRow key={id}>
            <ShortcutLabel>{label}</ShortcutLabel>
            <ShortcutKey>{displayShortcut(shortcut)}</ShortcutKey>
          </ShortcutRow>
        ))}
        {visibleShortcuts.length === 0 && (
          <NoShortcutsFound>No matching shortcuts</NoShortcutsFound>
        )}
      </ShortcutsList>
    </>
  );
}

/** Scrolls inside the fixed-height overlay panel instead of spilling out. */
const ShortcutsList = styled.div`
  flex: 1;
  min-height: 0;
  overflow-y: auto;
`;

const NoShortcutsFound = styled.div`
  padding: 1rem;
  color: ${p => p.theme.colors.textLight};
  font-size: 0.875rem;
`;

// ─── OverlayContainer ──────────────────────────────────────────────────────────

/**
 * Full-window palette for the /app/launcher fallback. The native panel loads
 * launcher.html and sends its queries to DesktopSearch in the main window.
 */
export function LauncherPalette({
  handlers,
}: {
  handlers: LauncherHandlers;
}): JSX.Element {
  const [session, setSession] = useState(0);

  useEffect(() => {
    const reset = () => setSession(n => n + 1);

    window.addEventListener(LAUNCHER_SHOW_EVENT, reset);

    return () => window.removeEventListener(LAUNCHER_SHOW_EVENT, reset);
  }, []);

  return (
    <OverlayPanel $fill data-testid='overlay-panel'>
      <SearchOverlay key={session} launcher={handlers} />
    </OverlayPanel>
  );
}

export function OverlayContainer(): JSX.Element {
  const request = useLauncherRequest();

  return (
    <>
      {request && <DesktopSearch request={request} />}
      <InAppOverlay />
    </>
  );
}

function InAppOverlay(): JSX.Element | null {
  // The navbar can open search while this lazy container is mounting.
  const overlay = useSyncExternalStore(subscribeOverlay, getOverlay);

  useHotkeys(
    shortcuts.search,
    e => {
      e.preventDefault();
      setOverlay('search');
    },
    {},
    [],
  );

  useHotkeys(
    shortcuts.keyboardShortcuts,
    e => {
      e.preventDefault();
      setOverlay('shortcuts');
    },
    {},
    [],
  );

  useHotkeys(
    'escape',
    () => {
      closeOverlay();
    },
    {},
    [overlay],
  );

  if (overlay === null) {
    return null;
  }

  return (
    <>
      <OverlayBackdrop onClick={closeOverlay} />
      <OverlayPanel
        data-testid='overlay-panel'
        onClick={e => e.stopPropagation()}
      >
        {overlay === 'search' && <SearchOverlay />}
        {overlay === 'shortcuts' && <ShortcutsOverlay />}
      </OverlayPanel>
    </>
  );
}

const ScopeChip = styled.div`
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.4rem 1rem;
  border-bottom: 1px solid ${p => p.theme.colors.bg2};
  font-size: 0.85rem;
  color: ${p => p.theme.colors.textLight};
`;

const ScopeClear = styled.button`
  border: none;
  background: none;
  cursor: pointer;
  color: inherit;
  font-size: 1rem;
  line-height: 1;
  padding: 0 0.25rem;
  border-radius: ${p => p.theme.radius};

  &:hover {
    background: ${p => p.theme.colors.bg1};
    color: ${p => p.theme.colors.text};
  }
`;
