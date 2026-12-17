import { styled } from 'styled-components';
import { FaCheck, FaChevronDown } from 'react-icons/fa6';
import { Collapse } from '@tomic/ui/components/Collapse';
import { useId, useRef, useState, type JSX } from 'react';
import {
  LuBlocks,
  LuListChecks,
  LuRocket,
  LuMessagesSquare,
  LuNetwork,
  LuSparkles,
  LuStar,
  LuUsersRound,
} from 'react-icons/lu';
import { useResizable } from '@tomic/ui/hooks/useResizable';
import { useLocalStorage } from '@tomic/resource-ui/hooks/useLocalStorage';
import { useSettings } from '../../helpers/AppSettings';
import { useLongPress } from '@hooks/useLongPress';
import { DropdownMenu } from '@tomic/resource-ui/components/Dropdown/index';
import { AutoOpenTrigger } from '@tomic/ui/components/Dropdown/AutoOpenTrigger';
import { Panel, panelTitle, usePanelList } from './usePanelList';
import { Shortcut } from './SidebarShortcuts';
import { SIDEBAR_BAR_HEIGHT, SIDEBAR_BAR_HEIGHT_TOUCH } from './SidebarCSSVars';

/** Height of one row in a sidebar section; anything shorter shows nothing. */
const ROW_HEIGHT = 32;
const MAX_HEIGHT = 1200;
/** Movement before a press on the header becomes a drag, not a click. */
const DRAG_THRESHOLD = 6;

const shortcutIcons = {
  [Panel.Tasks]: LuListChecks,
  [Panel.Messages]: LuMessagesSquare,
  [Panel.AIChats]: LuSparkles,
  [Panel.Favorites]: LuStar,
  [Panel.SharedWithMe]: LuUsersRound,
  [Panel.Ontologies]: LuNetwork,
  [Panel.Apps]: LuBlocks,
  [Panel.GettingStarted]: null,
};

function shortcutLabel(panel: Panel, title: string) {
  switch (panel) {
    case Panel.Tasks:
      return 'Tasks';
    case Panel.Messages:
      return 'Chats';
    case Panel.AIChats:
      return 'AI';
    case Panel.SharedWithMe:
      return 'Shared';
    default:
      return title;
  }
}

export interface SideBarPanelProps {
  panel: Panel;
  /** Whether the panel's full page is the current route. */
  current?: boolean;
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
  current,
  title = panelTitle(panel),
  heightStorageKey,
  initialHeight = 320,
  actions,
  open: controlledOpen,
  onOpenChange,
  'data-testid': dataTestId,
}: React.PropsWithChildren<SideBarPanelProps>): JSX.Element {
  const sectionId = useId();
  const { showSidebarIcons } = useSettings();
  const Icon = shortcutIcons[panel];
  const HeaderIcon = Icon ?? LuRocket;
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
  const suppressToggle = useRef(false);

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
        suppressToggle.current = true;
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
    if (suppressToggle.current) {
      suppressToggle.current = false;

      return;
    }

    if (open) setOpen(false);
    else openPanel();
  };

  const toggleLabel = `${open ? 'Collapse' : 'Expand'} ${title}`;
  const interactions: React.ButtonHTMLAttributes<HTMLButtonElement> = {
    ...longPress.handlers,
    onClick: toggle,
    onPointerDown: e => {
      longPress.handlers.onPointerDown(e);
      (open ? dragAreaListeners.onPointerDown : startOpeningDrag)?.(e);
    },
    onContextMenu: e => {
      e.preventDefault();
      setMenuPoint({ x: e.clientX, y: e.clientY });
    },
    // The release after a resize or a long press must not toggle the panel.
    onClickCapture: e => {
      if (longPress.consumeClick()) {
        e.preventDefault();
        e.stopPropagation();

        return;
      }

      dragAreaListeners.onClickCapture?.(e);
    },
  };

  return (
    <Wrapper data-testid={dataTestId}>
      {Icon && (
        <Shortcut
          {...interactions}
          aria-expanded={open}
          aria-label={toggleLabel}
          aria-current={current ? 'page' : undefined}
          aria-controls={sectionId}
          title={title}
        >
          <Icon aria-hidden />
          <span>{shortcutLabel(panel, title)}</span>
        </Shortcut>
      )}
      <Section
        id={sectionId}
        role='group'
        aria-label={title}
        hidden={!!Icon && !open}
      >
        <HeaderRow>
          <HeaderButton
            type='button'
            {...interactions}
            aria-expanded={open}
            aria-label={Icon ? title : toggleLabel}
            title={open ? 'Drag to resize' : 'Click or drag to open'}
          >
            {showSidebarIcons && <HeaderIcon aria-hidden />}
            <PanelTitle>{title}</PanelTitle>
            <Caret
              aria-hidden
              $open={open}
              $dragging={isDragging || openingDrag}
            />
          </HeaderButton>
          {typeof actions === 'function' ? actions({ openPanel }) : actions}
        </HeaderRow>
        <StyledCollapse open={open} $instant={openingDrag}>
          <PanelContent ref={contentRef} style={{ maxHeight: size }}>
            {children}
          </PanelContent>
        </StyledCollapse>
      </Section>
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
    </Wrapper>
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
  font-size: 0.75rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: ${p => p.theme.colors.textLight};
  text-align: start;
  white-space: nowrap;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
`;

/** Shows the section can fold: points down while open, right while closed. */
const Caret = styled(FaChevronDown)<{ $open: boolean; $dragging: boolean }>`
  margin-left: auto;
  flex-shrink: 0;
  font-size: 0.65rem;
  color: ${p => p.theme.colors.textLight};
  opacity: ${p => (p.$dragging ? 1 : 0)};
  transform: rotate(${p => (p.$open ? 0 : -90)}deg);
  transition:
    transform 150ms ease,
    opacity 150ms ease;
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
  width: 100%;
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

  &[aria-expanded='true'] {
    touch-action: none;
    cursor: row-resize;
  }

  &:focus-visible ${Caret} {
    opacity: 1;
  }

  /* Callout and text selection would fight the long-press menu. */
  -webkit-touch-callout: none;
  user-select: none;
  align-self: stretch;

  @media (pointer: coarse) {
    ${Caret} {
      opacity: 0.5;
    }
  }

  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
    }

    &:hover ${Caret} {
      opacity: 1;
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

const Wrapper = styled.div`
  /* The shortcut and its expanded panel are separate grid items. */
  display: contents;
`;

const Section = styled.div`
  grid-column: 1 / -1;
  order: -1;
  display: flex;
  &[hidden] {
    display: none;
  }
  flex-direction: column;
  align-items: stretch;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  max-height: fit-content;
  box-sizing: border-box;
`;
