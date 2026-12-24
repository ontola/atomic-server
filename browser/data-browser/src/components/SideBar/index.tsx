import { styled } from 'styled-components';
import * as React from 'react';
import { useHover } from '../../helpers/useHover';
import { useSettings } from '../../helpers/AppSettings';
import { SideBarDrive } from './SideBarDrive';
import { DndContext, DragOverlay } from '@dnd-kit/core';
import { createPortal } from 'react-dom';
import { SidebarDropZones } from './SidebarDropZones';
import { SidebarItemTitle } from './ResourceSideBar/SidebarItemTitle';
import { sidebarCollisionDetection, useSidebarDnd } from './useSidebarDnd';
import {
  DragAreaBase,
  responsiveWidth,
  useResizable,
} from '../../hooks/useResizable';
import { useCombineRefs } from '@tomic/ui/hooks/useCombineRefs';
import { AccountMenu } from './AccountMenu';
import { NotificationsPanel } from './NotificationsPanel';
import { useInbox } from '../../hooks/useInbox';
import { SideBarHomePanels } from './SideBarHomePanels';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { useSidebarSwipe } from '../../hooks/useSidebarSwipe';
import { Column } from '@tomic/ui/components/Row';
import { AppsPanel } from './AppsPanel';
import { OntologiesPanel } from './OntologySideBar/OntologiesPanel';
import { SideBarPanel } from './SideBarPanel';
import { TasksPanel, useIncludePrivateTasks } from './TasksPanel';
import { panelURL } from './panelNavigation';
import { Panel, availablePanels, usePanelList } from './usePanelList';
import { SIDEBAR_ROW_HEIGHT, SIDEBAR_WIDTH_PROP } from './SidebarCSSVars';
import { useRef, type JSX } from 'react';
import { CalculatedPageHeight } from '@tomic/ui/globalCssVars';
import { AIChatsPanel } from './AIPanel';
import { OnboardingTasks } from './GettingStartedPanel';
import { ChromeTheme } from '../../styling';
import { PanelBackdrop, PanelLayout, panelTransition } from '../PanelLayout';
import { useRightPanel } from '../RightPanel/RightPanelContext';
import { RIGHT_PANEL_OVERLAY_BREAKPOINT } from '../RightPanel/layout';

const SideBarDriveMemo = React.memo(SideBarDrive);

export function SideBar(): JSX.Element {
  const targetRef = useRef<HTMLDivElement>(null);

  const { drive, agent, sideBarDockable, sideBarLocked, setSideBarLocked } =
    useSettings();
  const [isRearanging, setIsRearanging] = React.useState(false);
  const {
    handleDragStart,
    handleDragEnd,
    handleDragCancel,
    draggingResource,
    sensors,
    animateDrop,
    dndExplanation,
    announcements,
  } = useSidebarDnd(setIsRearanging);
  const { activePanel } = useRightPanel();
  const [ref, hoveringOverSideBar, listeners] = useHover<HTMLElement>();
  const rightPanelOverlays = useMediaQuery(
    `(max-width: ${RIGHT_PANEL_OVERLAY_BREAKPOINT - 1}px)`,
  );

  const { size, dragAreaRef, isDragging, dragAreaListeners } = useResizable({
    initialSize: responsiveWidth({ large: 300, laptop: 240 }),
    minSize: 200,
    maxSize: 2000,
    targetRef,
  });

  // Touch: swipe right (from the left part of the content, past the OS
  // back-gesture edge) opens/locks the sidebar; swipe left closes it. Not
  // gated on screen width — tablets are wide AND touch-first. Mouse/trackpad
  // input never emits touch events, so desktops are unaffected.
  useSidebarSwipe({
    enabled: true,
    open: sideBarLocked,
    onOpen: () => setSideBarLocked(true),
    onClose: () => setSideBarLocked(false),
  });

  const Panels = agent ? SignedInPanels : PanelStack;

  const mountRefs = useCombineRefs([ref, targetRef]);

  const closeSideBar = React.useCallback(() => {
    if (!sideBarDockable) setSideBarLocked(false);
  }, [sideBarDockable, setSideBarLocked]);

  const docked = sideBarDockable && sideBarLocked;
  const sidebarVisible =
    sideBarLocked ||
    (hoveringOverSideBar &&
      sideBarDockable &&
      !(rightPanelOverlays && activePanel));

  return (
    <SideBarContainer
      data-side-panel='left'
      $width={SIDEBAR_WIDTH_PROP.var()}
      $size={size}
      $expanded={docked}
      $dragging={isDragging}
    >
      <ChromeTheme>
        <StyledNav
          ref={mountRefs}
          data-testid='sidebar'
          locked={docked}
          exposed={sidebarVisible}
          $dragging={isDragging}
          {...listeners}
        >
          {/* The DndContext lives here so the tree (draggables, drop edges) and
              the Favorites / Trash zones (which take the panels' place while
              dragging) share one context. It renders no DOM of its own. */}
          <DndContext
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
            sensors={sensors}
            // `closestCenter` lets the 3-pixel `DropEdge` strips between
            // siblings win over the much-taller "drop onto folder row"
            // targets when the dragged item is over a sibling gap. With the
            // default `rectIntersection` the bigger row always swallowed
            // every drop and inter-sibling reordering became unreachable. The
            // Favorites / Trash zones take priority while the pointer is on
            // them.
            collisionDetection={sidebarCollisionDetection}
            accessibility={{
              announcements,
              screenReaderInstructions: {
                draggable: dndExplanation,
              },
            }}
          >
            {/* The key is set to make sure the component is re-loaded when the baseURL changes */}
            <SideBarDriveMemo onItemClick={closeSideBar} key={drive} />
            {/* While dragging, the zones take the panels' spot. The panels are
                hidden (display: none), not unmounted, so their state and
                scroll position survive the drag. */}
            <SidebarDropZones draggingResource={draggingResource} />
            <MenuWrapper $hidden={!!draggingResource}>
              <OnboardingTasks key={drive} />
              <Panels
                key={agent?.subject}
                drive={drive}
                onItemClick={closeSideBar}
              />
            </MenuWrapper>
            {createPortal(
              <DragOverlay dropAnimation={animateDrop}>
                {draggingResource && (
                  <SidebarItemTitle subject={draggingResource} dragPreview />
                )}
              </DragOverlay>,
              document.body,
            )}
          </DndContext>
          {!isRearanging && (
            <SideBarDragArea
              ref={dragAreaRef}
              isDragging={isDragging}
              {...dragAreaListeners}
            />
          )}
        </StyledNav>
      </ChromeTheme>
      <SideBarOverlay
        onClick={() => setSideBarLocked(false)}
        $visible={sideBarLocked && !sideBarDockable}
        aria-hidden
      />
    </SideBarContainer>
  );
}

type PanelStackProps = { drive: string; onItemClick: () => void };

/** The panel and the account menu share one subscription to the private inbox. */
function SignedInPanels(props: PanelStackProps) {
  const inbox = useInbox();

  const includePrivate = useIncludePrivateTasks();

  return (
    <PanelStack {...props} inbox={inbox} includePrivate={includePrivate} />
  );
}

function PanelStack({
  drive,
  onItemClick,
  inbox,
  includePrivate = false,
}: PanelStackProps & {
  inbox?: ReturnType<typeof useInbox>;
  includePrivate?: boolean;
}) {
  const { enabledPanels } = usePanelList();
  // The drive header, account row and seven folded panels alone take about
  // 20rem. In a short window put the shortcuts in More without changing
  // which panels the user pinned, expanded or resized.
  const compact = useMediaQuery('(max-height: 34rem)');
  const showNotifications = enabledPanels.has(Panel.Notifications);
  const hiddenPanels = availablePanels(!!inbox)
    .filter(panel => compact || !enabledPanels.has(panel))
    .map(panel => ({ panel, url: panelURL(panel, includePrivate) }));

  return (
    <>
      <PanelList gap='0' align='stretch' $compact={compact}>
        {inbox && showNotifications && (
          <NotificationsPanel inbox={inbox} onItemClick={onItemClick} />
        )}
        {enabledPanels.has(Panel.Tasks) && (
          <TasksPanel
            includePrivate={includePrivate}
            key={`tasks:${drive}`}
            onItemClick={onItemClick}
          />
        )}
        <SideBarHomePanels onItemClick={onItemClick} />
        {enabledPanels.has(Panel.AIChats) && (
          <AIChatsPanel key={`ai-chats:${drive}`} />
        )}
        {enabledPanels.has(Panel.Ontologies) && (
          <SideBarPanel
            panel={Panel.Ontologies}
            heightStorageKey='ontologiesPanelHeight'
            initialHeight={160}
            key={`ontologies:${drive}`}
          >
            <OntologiesPanel />
          </SideBarPanel>
        )}
        {enabledPanels.has(Panel.Apps) && (
          <AppsPanel onItemClick={onItemClick} key={drive} />
        )}
      </PanelList>
      <AccountMenu
        onItemClick={onItemClick}
        hiddenPanels={hiddenPanels}
        unread={showNotifications && !compact ? 0 : (inbox?.unread ?? 0)}
      />
    </>
  );
}

interface StyledNavProps {
  locked: boolean;
  exposed: boolean;
  $dragging: boolean;
}

const StyledNav = styled.nav<StyledNavProps>`
  ${SIDEBAR_ROW_HEIGHT.define('1.875rem')}
  @media (pointer: coarse) {
    ${SIDEBAR_ROW_HEIGHT.define('2.5rem')}
  }
  z-index: ${p => p.theme.zIndex.sidebar + 2};
  box-sizing: border-box;
  background: ${p => p.theme.colors.bg};
  transition: ${p => panelTransition(p.$dragging, 'transform', 'opacity')};
  left: 0;
  transform: ${p =>
    p.exposed ? 'translateX(0)' : 'translateX(calc(-100% + 0.5rem))'};
  opacity: ${p => (p.exposed ? 1 : 0)};
  height: ${CalculatedPageHeight.var()};
  width: ${SIDEBAR_WIDTH_PROP.var()};
  position: absolute;
  border-right: ${p => `1px solid ${p.theme.colors.bg2}`};
  box-shadow: ${p => (p.locked ? 'none' : p.theme.boxShadowSoft)};
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  overflow-x: hidden;
`;

/** A line, not another row style, sets the panels apart from the drive. */
const MenuWrapper = styled.div<{ $hidden?: boolean }>`
  display: ${p => (p.$hidden ? 'none' : 'flex')};
  margin-top: auto;
  flex-direction: column;
  min-height: 0;
  border-top: 1px solid ${p => p.theme.colors.bg2};
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding-block: 0.375rem ${p => p.theme.size()};
  /* Same horizontal inset as drive {@link SideBarDrive} ListWrapper */
  padding-inline: ${p => p.theme.margin}rem;
`;

// Several expanded panels can exceed even a tall window. Let their stack
// scroll independently of both the drive and the account row.
const PanelList = styled(Column)<{ $compact: boolean }>`
  display: ${p => (p.$compact ? 'none' : 'flex')};
  overflow-y: auto;
  /* At the end of a panel, a swipe can continue to the next panel. */
  overscroll-behavior-y: contain;
  & > * {
    flex-shrink: 0;
  }
`;

const SideBarContainer = styled(PanelLayout).attrs<{ $size: string }>(p => ({
  style: {
    [SIDEBAR_WIDTH_PROP.raw]: p.$size,
  } as Record<string, string>,
}))`
  @media print {
    display: none;
  }
`;

/** Shown on mobile devices to close the panel */
const SideBarOverlay = styled(PanelBackdrop)`
  z-index: ${p => p.theme.zIndex.sidebar + 1};
`;

const SideBarDragArea = styled(DragAreaBase)`
  --handle-margin: 1rem;
  height: calc(100% - var(--handle-margin) * 2);
  margin-top: var(--handle-margin);
  width: 12px;
  right: -6px;
  top: 0;
  bottom: 0;
`;
