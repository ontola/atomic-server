import { styled } from 'styled-components';
import { FaCheck, FaChevronDown } from 'react-icons/fa6';
import { Collapse } from '@tomic/ui/components/Collapse';
import { useId, useRef, useState, type JSX } from 'react';
import {
  LuBlocks,
  LuBell,
  LuListChecks,
  LuMessagesSquare,
  LuNetwork,
  LuSparkles,
  LuStar,
  LuUsersRound,
} from 'react-icons/lu';
import { useResizable } from '@tomic/ui/hooks/useResizable';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { useLocation } from '@tanstack/react-router';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { useNavigateWithTransition } from '../../hooks/useNavigateWithTransition';
import { paths } from '../../routes/paths';
import { constructURL } from '../../helpers/navigation';
import { useSettings } from '../../helpers/AppSettings';
import { useLongPress } from '@hooks/useLongPress';
import { DropdownMenu } from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { Panel, panelTitle, usePanelList } from './usePanelList';
import { SIDEBAR_BAR_HEIGHT, SIDEBAR_BAR_HEIGHT_TOUCH } from './SidebarCSSVars';

/** Height of one row in a sidebar section; anything shorter shows nothing. */
const ROW_HEIGHT = 32;
const MAX_HEIGHT = 1200;
/** Movement before a press on the header becomes a drag, not a click. */
const DRAG_THRESHOLD = 6;

const panelIcons = {
  [Panel.Tasks]: LuListChecks,
  [Panel.Notifications]: LuBell,
  [Panel.Messages]: LuMessagesSquare,
  [Panel.AIChats]: LuSparkles,
  [Panel.Favorites]: LuStar,
  [Panel.SharedWithMe]: LuUsersRound,
  [Panel.Ontologies]: LuNetwork,
  [Panel.Apps]: LuBlocks,
};

const panelPaths = {
  [Panel.Tasks]: paths.myTasks,
  [Panel.Notifications]: paths.notifications,
  [Panel.Messages]: paths.messages,
  [Panel.AIChats]: paths.aiChats,
  [Panel.Favorites]: paths.favorites,
  [Panel.SharedWithMe]: paths.sharedWithMe,
  [Panel.Ontologies]: paths.ontologies,
  [Panel.Apps]: paths.apps,
};

export interface SideBarPanelProps {
  panel: Panel;
  /** Optional initial filters for the full page. */
  pageSearch?: Record<string, string>;
  pageLabel?: string;
  badge?: React.ReactNode;
  /** Override the panel name when the header depends on its contents. */
  title?: string;
  /** Stable, untranslated key for the section's height preference. */
  heightStorageKey: string;
  initialHeight?: number;
  /** Header buttons; a function gets `openPanel` to unfold a closed section. */
  actions?:
    | React.ReactNode
    | ((api: { openPanel: () => void }) => React.ReactNode);
  /**
   * Controlled open state, for a panel whose fold state is stored elsewhere
   * (the user's settings). Without these it lives in localStorage.
   */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  'data-testid'?: string;
}

export function SideBarPanel({
  children,
  panel,
  pageSearch,
  pageLabel,
  badge,
  title = panelTitle(panel),
  heightStorageKey,
  initialHeight = 320,
  actions,
  open: controlledOpen,
  onOpenChange,
  'data-testid': dataTestId,
}: React.PropsWithChildren<SideBarPanelProps>): JSX.Element {
  const sectionId = useId();
  const { showSidebarIcons, sideBarDockable, setSideBarLocked } = useSettings();
  const navigate = useNavigateWithTransition();
  const path = panelPaths[panel];
  const current = useLocation({
    select: location => location.pathname === path,
  });
  const HeaderIcon = panelIcons[panel];
  const [localOpen, setLocalOpen] = useLocalStorage(
    `${heightStorageKey}.open`,
    false,
  );
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const contentRef = useRef<HTMLDivElement>(null);
  const [storedHeight, setStoredHeight] = useLocalStorage(
    heightStorageKey,
    initialHeight,
  );

  // Both drag directions close below one row and keep the last usable height.
  const finishResize = (height: number) => {
    if (height >= ROW_HEIGHT) {
      setStoredHeight(height);
    } else {
      setOpen(false);
    }
  };

  const { size, dragAreaListeners, isDragging, setSize } = useResizable({
    initialSize: storedHeight,
    minSize: 0,
    maxSize: MAX_HEIGHT,
    targetRef: contentRef,
    edge: 'bottom',
    mode: 'delta',
    threshold: DRAG_THRESHOLD,
    onResizeEnd: finishResize,
  });

  // Dragging a closed section's header opens it and follows the pointer, the
  // same gesture as resizing an open one: up is taller.
  const [openingDrag, setOpeningDrag] = useState(false);
  const suppressNavigation = useRef(false);

  const startOpeningDrag = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    const startY = event.clientY;
    let opened = false;
    let height = 0;

    const move = (e: PointerEvent) => {
      const grow = startY - e.clientY;
      if (!opened && grow < DRAG_THRESHOLD) return;

      if (!opened) {
        opened = true;
        suppressNavigation.current = true;
        setOpeningDrag(true);
        setSize(0);
        setOpen(true);
      }

      height = Math.min(MAX_HEIGHT, Math.max(0, grow));
      setSize(height);
    };

    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      if (!opened) return;
      setOpeningDrag(false);
      finishResize(height);
    };

    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  };

  const { enabledPanels, enablePanel, disablePanel } = usePanelList();
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number }>();
  const longPress = useLongPress(setMenuPoint);

  const openPanel = () => {
    if (open) return;
    setSize(storedHeight);
    setOpen(true);
  };

  const toggle = () => {
    if (open) setOpen(false);
    else openPanel();
  };

  const toggleLabel = `${open ? 'Collapse' : 'Expand'} ${title}`;
  const interactions: React.ButtonHTMLAttributes<HTMLButtonElement> = {
    ...longPress.handlers,
    onClick: () => {
      navigate(pageSearch ? constructURL(path, pageSearch) : path);
      if (!sideBarDockable) setSideBarLocked(false);
    },
    onPointerDown: e => {
      suppressNavigation.current = false;
      longPress.handlers.onPointerDown(e);
      (open ? dragAreaListeners.onPointerDown : startOpeningDrag)?.(e);
    },
    onContextMenu: e => {
      e.preventDefault();
      setMenuPoint({ x: e.clientX, y: e.clientY });
    },
    // A drag or long press on the title must not navigate on release.
    onClickCapture: e => {
      if (
        longPress.consumeClick() ||
        (suppressNavigation.current && e.detail !== 0)
      ) {
        e.preventDefault();
        e.stopPropagation();

        return;
      }

      dragAreaListeners.onClickCapture?.(e);
    },
  };

  return (
    <Section data-testid={dataTestId} role='group' aria-label={title}>
      <HeaderRow>
        <HeaderButton
          type='button'
          {...interactions}
          data-testid={
            panel === Panel.Notifications
              ? 'sidebar-notifications-button'
              : `${panel}-open-page`
          }
          aria-label={pageLabel ?? title}
          aria-current={current ? 'page' : undefined}
          title={title}
        >
          {showSidebarIcons && <HeaderIcon aria-hidden />}
          <PanelTitle>{title}</PanelTitle>
          {badge}
        </HeaderButton>
        {typeof actions === 'function' ? actions({ openPanel }) : actions}
        <ToggleButton
          type='button'
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={open}
          aria-controls={sectionId}
          onClick={toggle}
        >
          <Caret
            aria-hidden
            $open={open}
            $dragging={isDragging || openingDrag}
          />
        </ToggleButton>
      </HeaderRow>
      <StyledCollapse open={open} $instant={openingDrag}>
        <PanelContent
          id={sectionId}
          ref={contentRef}
          style={{ maxHeight: size }}
        >
          {children}
        </PanelContent>
      </StyledCollapse>
      {menuPoint && (
        <DropdownMenu
          Trigger={AutoOpenTrigger}
          searchable={false}
          anchorPoint={menuPoint}
          bindActive={active => !active && setMenuPoint(undefined)}
          items={Object.values(Panel).map(item => {
            const enabled = enabledPanels.has(item);

            return {
              id: `toggle-${item}`,
              label: panelTitle(item),
              icon: (
                <FaCheck
                  style={{ visibility: enabled ? 'visible' : 'hidden' }}
                />
              ),
              keepOpen: true,
              onClick: () => (enabled ? disablePanel(item) : enablePanel(item)),
            };
          })}
        />
      )}
    </Section>
  );
}

const HeaderRow = styled.div`
  display: flex;
  align-items: center;
  gap: 0.25rem;
  min-height: ${SIDEBAR_BAR_HEIGHT};

  @media (pointer: coarse) {
    min-height: ${SIDEBAR_BAR_HEIGHT_TOUCH};
  }
`;

const PanelTitle = styled.span`
  font-size: 0.875rem;
  font-weight: 600;
  color: inherit;
  text-align: start;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
`;

/** Shows the section can fold: points down while open, right while closed. */
const Caret = styled(FaChevronDown)<{ $open: boolean; $dragging: boolean }>`
  flex-shrink: 0;
  font-size: 0.65rem;
  color: ${p => p.theme.colors.textLight};
  opacity: ${p => (p.$dragging ? 1 : 0.55)};
  transform: rotate(${p => (p.$open ? 0 : -90)}deg);
  transition:
    transform 150ms ease,
    opacity 150ms ease;
`;

const ToggleButton = styled(IconButton)`
  flex-shrink: 0;
  font-size: 1rem;

  &:hover ${Caret}, &:focus-visible ${Caret} {
    opacity: 1;
  }
  @media (pointer: coarse) {
    width: ${SIDEBAR_BAR_HEIGHT_TOUCH};
    height: ${SIDEBAR_BAR_HEIGHT_TOUCH};
  }
`;

const HeaderButton = styled.button`
  background: none;
  border: none;
  margin: 0;
  padding: 0.35rem 0.5rem;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  cursor: pointer;
  border-radius: ${p => p.theme.radius};
  box-sizing: border-box;
  flex: 1;
  min-width: 0;
  text-align: start;
  gap: 0.5rem;

  color: ${p => p.theme.colors.textLight};
  > svg {
    flex-shrink: 0;
  }

  > svg:first-child {
    font-size: 1rem;
  }

  &[aria-current='page'] {
    color: ${p => p.theme.colors.main};
  }

  touch-action: none;

  /* Callout and text selection would fight the long-press menu. */
  -webkit-touch-callout: none;
  user-select: none;
  align-self: stretch;

  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
    }

    &:hover ${PanelTitle} {
      color: ${p => p.theme.colors.text};
    }
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 2px;
  }
`;

const PanelContent = styled.div`
  overflow-y: auto;
  overscroll-behavior-y: contain;
`;

const StyledCollapse = styled(Collapse)<{ $instant: boolean }>`
  /* Following a drag: the pointer sets the height, not the animation. */
  ${p => (p.$instant ? 'transition: none;' : '')}
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  padding-inline: 0;
  padding-bottom: 0;
`;

const Section = styled.div`
  display: flex;
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  max-height: fit-content;
  box-sizing: border-box;
`;
