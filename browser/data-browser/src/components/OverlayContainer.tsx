import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type JSX,
  useMemo,
} from 'react';
import { plural } from '@tomic/resource-ui/helpers/plural';
import { useHotkeys } from 'react-hotkeys-hook';
import { styled } from 'styled-components';
import { displayShortcut, shortcuts } from '../actions/shortcuts';
import { listShortcutHelp } from '../actions/catalog';
import { matchActionsForPalette } from '../actions/matchActions';
import { usePaletteItems } from '../actions/usePaletteItems';
import { useTaskFromSearch } from '../actions/useTaskFromSearch';
import type { MenuItemMinimial } from '@tomic/resource-ui/components/Dropdown/index';
import { resourceActions } from '../actions/resourceActions';
import { runAction } from '../actions/runAction';
import { useActionContext } from '../actions/useActionContext';
import type { ActionDefinition } from '../actions/types';
import { useNavigateWithTransition } from '../hooks/useNavigateWithTransition';
import { constructOpenURL } from '../helpers/navigation';
import { useCurrentSubject } from '../helpers/useCurrentSubject';
import {
  ConfirmationDialog,
  ConfirmationDialogTheme,
} from '@tomic/resource-ui/components/ConfirmationDialog';
import { ResourceInline } from '@tomic/resource-ui/views/ResourceInline/index';
import { ResourceUsage } from '@tomic/resource-ui/components/ResourceUsage/index';
import {
  useServerSearch,
  useStore,
  ai,
  core,
  dataBrowser,
  useArray,
  useResource,
  useResources,
  useString,
  useTitle,
  type Ai,
  type DataBrowser,
  type Resource,
  type Server,
  type Store,
} from '@tomic/react';
import { useSettings } from '../helpers/AppSettings';
import { useMediaQuery } from '../hooks/useMediaQuery';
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
import { driveDisplayName } from '../helpers/driveDisplayName';
import {
  mergeRecents,
  matchOtherDrive,
  mergeSearchHits,
  otherDrives,
} from '../helpers/crossDriveSearch';

import { InlineFormattedResourceList } from '@tomic/resource-ui/components/InlineFormattedResourceList';
import { FaMagnifyingGlass, FaComments, FaListCheck } from 'react-icons/fa6';
import ResourceCard from '../views/Card/ResourceCard';
import ResourceRow from '@tomic/resource-ui/views/ResourceRow';
import { AIChatPreview } from '../routes/Search/AIChatPreview';
import type { ChatMatch } from '../routes/Search/chatMatches';
import {
  paletteResults,
  type PaletteResult,
} from '../routes/Search/paletteResults';
import { focusItem } from '../helpers/focusedItem';
import { ChatMatchRow } from '../routes/Search/ChatMatchRow';
import { useChatMatches } from '../routes/Search/useChatMatches';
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
  type OverlayType,
} from './overlayState';
import {
  getRecentResources,
  getAllRecentResources,
  removeRecentResource,
} from '@tomic/resource-ui/helpers/recentResources';
import { withoutUnavailable } from '@tomic/resource-ui/helpers/unavailableResources';
import { useDocumentText } from '../hooks/useDocumentText';
import { getSearchResultHint } from '../helpers/searchResultHint';
import {
  LAUNCHER_SHOW_EVENT,
  TASK_FROM_SEARCH,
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
  display: flex;
  flex: 1;
  overflow: hidden;
  min-height: 0;
`;

const ResultsList = styled.div`
  flex: 1;
  min-width: 0;
  overflow-y: auto;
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

type PaletteRow =
  | { kind: 'action'; action: ActionDefinition }
  | { kind: 'place'; item: MenuItemMinimial }
  | PaletteResult
  | { kind: 'aiChat' }
  | { kind: 'newTask' };

function SearchOverlay({
  launcher,
}: {
  /** Set in the desktop launcher window: results open in the main window. */
  launcher?: LauncherHandlers;
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const { drive } = useSettings();
  const { privateDrive } = usePrivateDrive();
  const { scope: urlScope } = useQueryScopeHandler();
  // "Search children" opens this palette limited to one resource; the chip
  // under the input shows that and can lift it.
  const [scopeOverride, setScopeOverride] = useState<string | null>(
    () => pendingSearchOverlayScope() ?? null,
  );
  const scope = scopeOverride ?? urlScope;
  const routerNavigate = useNavigateWithTransition();

  const navigate = (path: string) => {
    // launcher_open hides its own panel. A second launcher_hide is Escape:
    // on macOS it would give focus straight back to the previous app.
    if (launcher) {
      launcher.open(path);

      return;
    }

    routerNavigate(path);
    closeOverlay();
  };

  const close = launcher ? launcher.close : closeOverlay;
  const store = useStore();
  const [currentSubject] = useCurrentSubject();
  const actionCtx = useActionContext(currentSubject ?? '');
  const [confirmingAction, setConfirmingAction] = useState<ActionDefinition>();
  const driveResource = useResource<Server.Drive>(drive);
  const [driveTags] = useArray(driveResource, dataBrowser.properties.tagList);
  const tagResources = useResources(driveTags);

  const handleStartAIChat = async (
    q: string,
    s: Store,
    d: string,
    n: (url: string) => void,
  ): Promise<void> => {
    const chatResource = await s.newResource<Ai.AiChat>({
      parent: d,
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

  const resultsRef = useRef<HTMLDivElement | null>(null);

  const [query, setQuery] = useState(pendingSearchOverlayQuery);
  const [selectedIndex, setSelected] = useState(0);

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

  // The launcher searches every drive: the current drive with its own search
  // (as the in-app palette does), the others in the cross-drive search below.
  const acrossDrives = !scope && filterIsEmpty;
  const allDrivesEqual = !!launcher && acrossDrives;
  const { results: driveResults, error } = useServerSearch(searchQuery, {
    debounce: 0,
    parents: scope || drive,
    include: true,
    filters,
    limit: 10,
    allowEmptyQuery: !filterIsEmpty,
  });

  // Without a scope the palette covers every drive in the switcher: the
  // current drive first, then the others, each result labelled with its drive.
  // Tags belong to one drive, so a tag filter keeps the search in this one.
  const { drives: allDrives } = useAllDrives();
  const otherDriveList = otherDrives(
    drive,
    allDrives,
    allDrivesEqual ? Infinity : undefined,
  );
  const otherHits = useOtherDriveSearch(
    searchQuery,
    otherDriveList,
    acrossDrives,
  );
  const results = mergeSearchHits(driveResults, otherHits);
  // Which drive a hit is in is only worked out for the rows that are shown,
  // from the parent chain the store has loaded (see `otherDriveOf` below).
  const driveOf = new Map<string, string>();

  // Nothing typed yet: offer what was opened recently, most recent first,
  // minus the page already open.
  const showRecent = !query.trim() && filterIsEmpty && !scope;
  const agentSubject = store.getAgent()?.subject;
  const recents = mergeRecents(
    // otherDriveList excludes this drive, even in the desktop launcher.
    { drive, subjects: getRecentResources(agentSubject, drive) },
    getAllRecentResources(agentSubject).filter(other =>
      otherDriveList.includes(other.drive),
    ),
  );

  if (showRecent) {
    recents.forEach(recent => driveOf.set(recent.subject, recent.drive));
  }

  // DMs and AI chats are not in the drive, so the server cannot find them.
  const chatMatches = useChatMatches(searchQuery, filterIsEmpty, scope);
  const chatSubjects = new Set(chatMatches.map(match => match.subject));
  const candidates = showRecent
    ? recents
        .map(recent => recent.subject)
        .filter(subject => subject !== currentSubject)
    : results.filter(subject => !chatSubjects.has(subject));
  // Deleted or trashed resources (possibly from an earlier session or another
  // device) are hidden, and forgotten when they were only a recent.
  const resources = useResources(useStableSubjects(candidates));
  const { available, gone } = withoutUnavailable(
    store,
    drive,
    candidates,
    resources,
  );
  const listed = showRecent ? available.slice(0, 8) : available;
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

  // `gone` is a new array every render; this key keeps the effect from
  // re-running until the set of gone recents actually changes.
  const goneKey = showRecent ? gone.join('\n') : '';

  useEffect(() => {
    if (goneKey) {
      goneKey
        .split('\n')
        .forEach(subject =>
          removeRecentResource(
            store.getAgent()?.subject,
            driveOf.get(subject) ?? drive,
            subject,
          ),
        );
    }
  }, [store, drive, goneKey]);

  const actionHits =
    currentSubject && !launcher
      ? matchActionsForPalette(query, resourceActions, actionCtx)
      : [];
  const placeHits = usePaletteItems(query);
  const commandCount = actionHits.length + placeHits.length;
  // Rendering, keyboard navigation and previews share one result order.
  const { hits, mixed } = paletteResults(
    searchQuery,
    chatMatches,
    listed,
    resources,
  );
  const fallbackIndex = commandCount + hits.length;
  const total =
    results.filter(subject => !chatSubjects.has(subject)).length +
    chatMatches.length;
  const createTask = useTaskFromSearch();
  const taskTitle = query.trim();
  const showAIChatRow = !!privateDrive && !!taskTitle && total === 0;
  const showTaskRow =
    !!createTask && !!taskTitle && commandCount === 0 && total === 0;
  const rows: PaletteRow[] = [
    ...actionHits.map(action => ({ kind: 'action' as const, action })),
    ...placeHits.map(item => ({ kind: 'place' as const, item })),
    ...hits,
    ...(showAIChatRow ? [{ kind: 'aiChat' as const }] : []),
    ...(showTaskRow ? [{ kind: 'newTask' as const }] : []),
  ];
  const totalItemCount = rows.length;

  useEffect(() => {
    // The launcher autofocuses on mount, before its first visible frame.
    if (launcher) return;

    const timer = setTimeout(() => inputRef.current?.focus(), 50);

    return () => clearTimeout(timer);
  }, [launcher]);

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value);
    setSelected(0);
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

    if (row.kind === 'chat') {
      const { subject, hit } = row.match;
      if (hit && !launcher) focusItem(hit.id);
      navigate(
        constructOpenURL(
          subject,
          launcher && hit ? { chatMessage: hit.id } : {},
        ),
      );

      return;
    }

    if (row.kind === 'result') {
      navigate(constructOpenURL(row.subject));

      return;
    }

    if (row.kind === 'newTask') {
      if (launcher) {
        launcher.run(TASK_FROM_SEARCH + taskTitle);
      } else {
        close();
        await createTask?.(taskTitle);
      }

      return;
    }

    if (privateDrive) {
      await handleStartAIChat(query, store, privateDrive, navigate);
    }
  };

  const handleKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        setSelected(prev => (prev >= totalItemCount - 1 ? prev : prev + 1));
        break;
      case 'ArrowUp':
        e.preventDefault();
        setSelected(prev => (prev > 0 ? prev - 1 : 0));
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

      void handleStartAIChat(query, store, privateDrive, navigate);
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

  const selected = rows[selectedIndex];
  const selectedChat =
    selected?.kind === 'chat' && selected.match.kind === 'ai'
      ? selected.match
      : undefined;
  const previewSubject =
    selected?.kind === 'result' ? selected.subject : selectedChat?.subject;
  const fitsLauncherPreview = useMediaQuery('(min-width: 38rem)');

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
      {error && !commandCount ? (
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
                  {commandCount > 0 && <SectionHeading>Actions</SectionHeading>}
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
                  {mixed && <SectionHeading>Results</SectionHeading>}
                  {!mixed && chatMatches.length > 0 && (
                    <SectionHeading>Chats</SectionHeading>
                  )}
                  {showRecent && listed.length > 0 && (
                    <SectionHeading>Recently opened</SectionHeading>
                  )}
                  {hits.map((hit, hitIndex) => {
                    const index = commandCount + hitIndex;

                    if (hit.kind === 'chat') {
                      return (
                        <ChatMatchRow
                          key={hit.match.subject}
                          match={hit.match}
                          query={searchQuery}
                          onHighlight={() => setSelected(index)}
                          index={index}
                          selected={index === selectedIndex}
                          onClick={() => {
                            setSelected(index);
                            void activateRow(hit);
                          }}
                        />
                      );
                    }

                    const { subject } = hit;

                    return (
                      <Fragment key={subject}>
                        {!mixed &&
                          !showRecent &&
                          index > 0 &&
                          hitIndex === chatMatches.length && (
                            <SectionHeading>Resources</SectionHeading>
                          )}
                        <ResultCard
                          query={searchQuery}
                          subject={subject}
                          inLauncher={!!launcher}
                          onHighlight={
                            launcher ? () => setSelected(index) : undefined
                          }
                          otherDrive={
                            allDrivesEqual || driveOf.get(subject) !== drive
                              ? driveOf.get(subject)
                              : undefined
                          }
                          index={index}
                          selected={index === selectedIndex}
                          onSelect={() => {
                            const open = () => void activateRow(hit);
                            if (launcher) return open();

                            setSelected(index);
                            setTimeout(open, 80);
                          }}
                        />
                      </Fragment>
                    );
                  })}
                  {showAIChatRow && (
                    <FallbackRow
                      data-search-fallback
                      data-index={fallbackIndex}
                      $selected={selectedIndex === fallbackIndex}
                      onClick={() => void activateRow({ kind: 'aiChat' })}
                    >
                      <FaComments size={16} />
                      <span>Start AI Chat with "{query}"</span>
                    </FallbackRow>
                  )}
                  {showTaskRow && (
                    <FallbackRow
                      data-search-fallback
                      data-testid='palette-new-task-from-query'
                      data-index={rows.length - 1}
                      $selected={selectedIndex === rows.length - 1}
                      onClick={() => void activateRow({ kind: 'newTask' })}
                    >
                      <FaListCheck size={16} />
                      <span>New task "{taskTitle}"</span>
                    </FallbackRow>
                  )}
                </Column>
              </ResultsArea>
            </ResultsList>
            {launcher && fitsLauncherPreview && previewSubject && (
              <PreviewPane key={previewSubject} data-testid='launcher-preview'>
                <CardPreview
                  launcher
                  subject={previewSubject}
                  match={selectedChat}
                  query={searchQuery}
                  onOpen={() => void activateRow(selected)}
                />
              </PreviewPane>
            )}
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
            {total > 0 && (
              <span>{plural(total, ['# result', '# results'])}</span>
            )}
          </FooterRow>
          {!launcher && previewSubject && (
            <PreviewFloat>
              <CardPreview
                key={previewSubject}
                subject={previewSubject}
                match={selectedChat}
                query={searchQuery}
                onOpen={() => void activateRow(selected)}
              />
            </PreviewFloat>
          )}
        </>
      )}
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
  inLauncher: boolean;
  /** Set when the result lives in another drive than the current one. */
  otherDrive?: string;
  query: string;
  index: number;
  selected: boolean;
  onSelect: () => void;
  onHighlight?: () => void;
}

interface PreviewProps {
  launcher?: boolean;
  subject: string;
  query: string;
  match?: ChatMatch;
  onOpen: () => void;
}

// Keep full-app resource cards interactive. The desktop launcher and AI
// message cards open their result through the same action as Enter.
function CardPreview({
  subject,
  match,
  query,
  onOpen,
  launcher,
}: PreviewProps) {
  const [currentSubject] = useCurrentSubject();
  const resource = useResource(subject);
  const [title] = useTitle(resource);
  const [classes] = useArray(resource, core.properties.isA);
  const isAI = !!match || classes.includes(ai.classes.aiChat);

  if (!launcher && !isAI) {
    return subject === currentSubject ? null : (
      <ResourceCard subject={subject} />
    );
  }

  return (
    <div style={{ position: 'relative' }}>
      <div inert>
        {isAI ? (
          <AIChatPreview subject={subject} match={match} query={query} />
        ) : (
          <ResourceCard subject={subject} initialInView />
        )}
      </div>
      <OpenPreview
        data-testid={launcher ? 'launcher-preview-open' : 'chat-preview-open'}
        type='button'
        tabIndex={-1}
        aria-label={title}
        onMouseDown={event => event.preventDefault()}
        onClick={onOpen}
      />
    </div>
  );
}

const PreviewPane = styled.aside`
  flex: 0 0 min(43%, 19rem);
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overflow-wrap: anywhere;
  border-left: 1px solid ${p => p.theme.colors.bg2};
  background: ${p => p.theme.colors.bg1};
  padding: 0.75rem;

  [inert] button {
    display: none;
  }
`;

const OpenPreview = styled.button`
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  background: transparent;
  cursor: pointer;
  border: none;
  border-radius: ${p => p.theme.radius};

  &:hover {
    outline: 1px solid ${p => p.theme.colors.main};
  }
`;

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

function SearchResultHint(props: HintProps) {
  if (!props.query.trim() || queryUrl(props.subject)) return null;

  return <MatchHint {...props} />;
}

function MatchHint({ subject, query }: HintProps): JSX.Element | null {
  const resource = useResource(subject) as Resource<
    DataBrowser.DocumentV2 | DataBrowser.Meeting
  >;
  const [title] = useTitle(resource);
  const [description] = useString(resource, core.properties.description);
  const document = useDocumentText(resource);
  const hint = useMemo(
    () => getSearchResultHint(query, { title, description, document }),
    [query, title, description, document],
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
  inLauncher,
  otherDrive,
  query,
  index,
  selected,
  onSelect,
  onHighlight,
}) => (
  <ResultRowWrapper
    data-index={index}
    $selected={selected}
    onMouseMove={selected ? undefined : onHighlight}
    onClick={onSelect}
    onClickCapture={event => {
      // Keep the link inside ResourceRow from navigating the launcher itself.
      if (!inLauncher) return;
      event.preventDefault();
      event.stopPropagation();
      onSelect();
    }}
  >
    <ResourceRow subject={subject} clickable />
    <SearchResultHint subject={subject} query={query} />
    {otherDrive && <DriveName drive={otherDrive} />}
  </ResultRowWrapper>
);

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
  const shortcuts_list = listShortcutHelp();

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
 * The Cmd+K palette alone, filling the window: the desktop launcher
 * (`/app/launcher`, opened with Option/Alt+A from any app). The window is
 * hidden rather than closed, so each time it is shown the palette starts over.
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

export function OverlayContainer(): JSX.Element | null {
  const [overlay, setOverlayState] = useState<OverlayType>(getOverlay);
  useEffect(() => subscribeOverlay(setOverlayState), []);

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
