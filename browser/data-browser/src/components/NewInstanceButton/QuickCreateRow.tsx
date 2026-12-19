import {
  FaComment,
  FaFileLines,
  FaFolder,
  FaPlus,
  FaTable,
  FaVideo,
} from 'react-icons/fa6';
import type { CSSProperties, JSX } from 'react';
import { css, keyframes, styled } from 'styled-components';
import { transparentize } from 'polished';
import { Row } from '@tomic/ui/components/Row';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { UiHint } from '../UiHint';
import { dismissUiHint, useUiHint } from '../../hooks/uiHint';
import { useNewResourceUI } from '../forms/NewForm/useNewResourceUI';
import { dataBrowser } from '@tomic/react';
import { useNewRoute } from '../../helpers/useNewRoute';
import { useNewActionDiscovered } from '../../hooks/useNewActionDiscovered';

interface QuickCreateRowProps {
  parent: string;
  className?: string;
  /** Keep the shortcuts visible on the folder page, including on touch screens. */
  showShortcuts?: boolean;
  /** Only the sidebar New button gets the initial highlight and onboarding hint. */
  sidebar?: boolean;
  /** e.g. close sidebar on narrow viewports (same callback as sidebar resource links). */
  onItemClick?: () => unknown;
}

/** Leading column width matches sidebar tree class / caret slot (see SidebarItemTitle). */
const SIDEBAR_LEADING_SLOT = '1.5rem';

/** Shared by the sidebar, the in-app palette and the desktop launcher.
 * Stable ids also serve as English search terms when titles are translated. */
export function useQuickCreateShortcuts() {
  return [
    {
      id: 'meeting',
      type: dataBrowser.classes.meeting,
      title: 'New Meeting',
      aliases: ['vergadering', 'overleg'],
      Icon: FaVideo,
    },
    {
      id: 'document',
      type: dataBrowser.classes.documentV2,
      title: 'New Document',
      aliases: [],
      Icon: FaFileLines,
    },
    {
      id: 'table',
      type: dataBrowser.classes.table,
      title: 'New Table',
      aliases: ['tabel'],
      Icon: FaTable,
    },
    {
      id: 'folder',
      type: dataBrowser.classes.folder,
      title: 'New Folder',
      aliases: ['map'],
      Icon: FaFolder,
    },
    {
      id: 'chatroom',
      type: dataBrowser.classes.chatroom,
      title: 'New ChatRoom',
      aliases: ['chat room', 'chatruimte'],
      Icon: FaComment,
    },
  ];
}

/** A row of buttons for quickly creating new resources */
export function QuickCreateRow({
  parent,
  className,
  sidebar = false,
  showShortcuts,
  onItemClick,
}: QuickCreateRowProps): JSX.Element {
  const createNewResource = useNewResourceUI();
  const [newActionDiscovered] = useNewActionDiscovered();
  const tableHint = useUiHint('new-table');
  const guideTable = sidebar && tableHint.text !== undefined;
  const highlight = sidebar && !newActionDiscovered && !guideTable;
  // The "New" button needs to land on /app/new with `parent` preserved as
  // `parentSubject` — otherwise NewRoute falls back to drive and any upload
  // there gets reparented to the drive instead of this row's container.
  const navigateToNewRoute = useNewRoute(parent);
  const shortcuts = useQuickCreateShortcuts();

  const trigger = (
    <NewResourceTrigger
      type='button'
      title='New resource'
      data-testid={sidebar ? 'sidebar-new-resource' : undefined}
      data-highlighted={highlight || undefined}
      $highlight={highlight}
      onClick={() => {
        if (guideTable) dismissUiHint();
        onItemClick?.();
        navigateToNewRoute();
      }}
    >
      <PlusSlot>
        <FaPlus />
      </PlusSlot>
      <NewLabelText>New</NewLabelText>
    </NewResourceTrigger>
  );

  return (
    <QuickRow
      data-guide-table={guideTable || undefined}
      gap='0.15rem'
      center
      align='center'
      className={className}
    >
      {sidebar ? <UiHint target='new-row'>{trigger}</UiHint> : trigger}
      {shortcuts.map(({ id, type, title, Icon }, index) => {
        const table = sidebar && id === 'table';
        const button = (
          <IconButton
            key={type}
            color={table && guideTable ? 'main' : 'textLight'}
            title={title}
            onClick={() => {
              if (sidebar) dismissUiHint();
              onItemClick?.();
              createNewResource(type, parent);
            }}
          >
            <Icon />
          </IconButton>
        );

        return showShortcuts ? (
          button
        ) : (
          <IconButtonWrapper
            key={type}
            style={{ '--i': index } as CSSProperties}
            data-table={table || undefined}
          >
            {table ? (
              <UiHint target='new-table' dismissOnClick>
                {button}
              </UiHint>
            ) : (
              button
            )}
          </IconButtonWrapper>
        );
      })}
    </QuickRow>
  );
}

/** Delay before the pulse, so it greets someone who's looking around rather
 *  than competing with the page they just landed on. */
const HIGHLIGHT_PULSE_DELAY = '20s';

const pulseRing = (color: string) => keyframes`
  0% { box-shadow: 0 0 0 0 ${transparentize(0.4, color)}; }
  70%, 100% { box-shadow: 0 0 0 0.45rem ${transparentize(1, color)}; }
`;

const NewResourceTrigger = styled.button<{ $highlight: boolean }>`
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  border: none;
  background: transparent;
  margin: 0;
  padding: 0.2rem;
  border-radius: ${p => p.theme.radius};
  cursor: pointer;
  color: ${p => p.theme.colors.textLight};
  font: inherit;

  &:hover {
    background-color: ${p => p.theme.colors.bg1};
  }

  &:active {
    background-color: ${p => p.theme.colors.bg2};
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 1px;
  }

  /* First-time users: an accent "New" with a soft tint, and after a while a
     few gentle pulses. box-shadow rather than a scale, so the box never
     moves under the pointer. Once the New page has been opened this falls
     back to the quiet grey row. */
  ${p =>
    p.$highlight &&
    css`
      padding-inline-end: 0.6rem;
      color: ${p.theme.colors.main};
      background-color: ${p.theme.colors.mainSelectedBg};
      font-weight: 500;
      animation: ${pulseRing(p.theme.colors.main)} 1.8s ease-out
        ${HIGHLIGHT_PULSE_DELAY} 4;

      &:hover {
        background-color: ${transparentize(0.85, p.theme.colors.main)};
      }

      @media (prefers-reduced-motion: reduce) {
        animation: none;
      }
    `}
`;

const PlusSlot = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: ${SIDEBAR_LEADING_SLOT};

  svg {
    font-size: 0.85rem;
  }
`;

const NewLabelText = styled.span`
  font-size: 0.9rem;
`;

/**
 * In the sidebar only "New" shows at rest. The class shortcuts slide in left to right when
 * the row is hovered or focused — a hint of what's there without a
 * permanent strip of grey icons under every tree. Touch has no hover, so
 * only the shortcut targeted by an active guide is shown there.
 */
const QuickRow = styled(Row)``;

const IconButtonWrapper = styled.span`
  @media (hover: none) {
    display: none;
  }

  opacity: 0;
  transform: translateX(-0.4rem);
  transition:
    opacity 0.15s ease-out,
    transform 0.15s ease-out;
  /* Stagger: each icon follows the previous one. */
  transition-delay: calc(var(--i, 0) * 40ms);

  ${QuickRow}:hover &,
  ${QuickRow}:focus-within & {
    opacity: 0.5;
    transform: none;
  }

  ${QuickRow}:hover &:hover,
  &:focus-within {
    opacity: 1;
  }

  /* Keep the target stationary and visible even without hover. */
  ${QuickRow}[data-guide-table] & {
    transition: none;
    transform: none;
    opacity: 0.5;
  }

  ${QuickRow}[data-guide-table] &[data-table] {
    display: inline-flex;
    opacity: 1;
  }

  @media (prefers-reduced-motion: reduce) {
    transform: none;
    transition-delay: 0s;
  }
`;
