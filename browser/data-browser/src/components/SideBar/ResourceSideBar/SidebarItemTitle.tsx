import { websiteVersionName } from '@chunks/Website/websiteVersionName';
import { forwardRef, memo, useState, type Ref } from 'react';
import { styled, keyframes } from 'styled-components';
import { SideBarItem } from '../SideBarItem';
import { FloatingActions, floatingHoverStyles } from './FloatingActions';
import { useResource, useTitle } from '@tomic/react';
import { ResourceGlyph } from '../../ResourceGlyph';
import { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities';
import { DraggableAttributes } from '@dnd-kit/core';
import { StyledLink, TextWrapper } from './shared';
import {
  SIDEBAR_TRANSITION_TAG,
  getTransitionName,
} from '../../../helpers/transitionName';
import { useSettings } from '../../../helpers/AppSettings';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { FaCaretRight, FaGripVertical } from 'react-icons/fa6';
import { SidebarPresence } from '../../Presence/SidebarPresence';

interface SidebarItemTitleProps {
  subject: string;
  active?: boolean;
  listeners?: SyntheticListenerMap;
  attributes?: DraggableAttributes;
  dragPreview?: boolean;
  onClick?: () => unknown;
  dragHandleRef?: Ref<HTMLButtonElement>;
  expanded?: boolean;
  /** Toggle folder open (separate from navigation link hover). */
  onToggleExpand?: () => void;
}

const NavResourceLink = styled(StyledLink)`
  display: flex;
  align-self: stretch;
  /* A held touch is ours (menu or drag): no native callout or selection. */
  -webkit-touch-callout: none;
  -webkit-user-select: none;
  user-select: none;
`;

export const SidebarItemTitle = memo(
  forwardRef<HTMLAnchorElement, SidebarItemTitleProps>(
    (
      {
        subject,
        active,
        listeners,
        attributes,
        dragPreview,
        onClick,
        dragHandleRef,
        expanded = false,
        onToggleExpand,
      },
      ref,
    ): React.JSX.Element => {
      const resource = useResource(subject);
      const { showSidebarIcons } = useSettings();
      // The keyboard sensor is registered only when keyboard reordering is on.
      // Keep pointer and long-press events on the whole row in either mode.
      const { onKeyDown, ...pointerListeners } = listeners ?? {};
      const hasDragHandle = typeof onKeyDown === 'function';

      // A resource's own icon image or emoji takes precedence over its
      // class icon (the precedence lives in ResourceGlyph).
      // With "Show icons in the sidebar" off there is no glyph at all: the
      // title starts at the row's own padding.
      const glyph = showSidebarIcons && (
        <GlyphSlot aria-hidden>
          <ResourceGlyph resource={resource} />
        </GlyphSlot>
      );
      // Reactive title via `useTitle` (subscribes to `name`/`shortname`/
      // `filename` LocalChange events through `useValue`'s
      // `useSyncExternalStore`). Reading the bare `resource.title` getter
      // here would render once at mount and never update — the row only
      // refreshed when navigation forced a top-down re-render, which is
      // the "title only updates when I click in the sidebar" symptom.
      const [storedTitle] = useTitle(resource);
      const title = websiteVersionName(storedTitle);

      // The context menu is only visible on hover or focus, so it mounts then.
      // Mounting one per row cost ~3 ms a render, on every row, every click.
      const [actionsArmed, setActionsArmed] = useState(false);
      const armActions = () => setActionsArmed(true);

      const label = (
        <TextWrapper>
          {!onToggleExpand && glyph && <LeadingSlot>{glyph}</LeadingSlot>}
          <TreeRowTitle>{title}</TreeRowTitle>
          {!dragPreview && <SidebarPresence subject={subject} />}
        </TextWrapper>
      );

      // Only the original row owns the link, controls and drop animation target.
      if (dragPreview) {
        return <DragPreview aria-hidden>{label}</DragPreview>;
      }

      const expandLabel = expanded ? 'Collapse folder' : 'Expand folder';

      const caret = <ExpandCaret $open={expanded} />;

      return (
        <ActionWrapper
          onPointerEnter={armActions}
          onFocus={armActions}
          data-sidebar-id={getTransitionName(SIDEBAR_TRANSITION_TAG, subject)}
        >
          {onToggleExpand && (
            <ExpandToggleButton
              type='button'
              aria-expanded={expanded}
              aria-label={expandLabel}
              title={expandLabel}
              onClick={onToggleExpand}
            >
              <GlyphWithCaret aria-hidden>
                {glyph}
                {showSidebarIcons ? <CaretBadge>{caret}</CaretBadge> : caret}
              </GlyphWithCaret>
            </ExpandToggleButton>
          )}
          <NavResourceLink
            subject={subject}
            clean
            ref={ref}
            aria-current={active ? 'page' : undefined}
            {...pointerListeners}
          >
            <ResourceTreeRow
              onClick={onClick}
              disabled={active}
              resource={subject}
            >
              {label}
            </ResourceTreeRow>
          </NavResourceLink>
          <FloatingActionsCell>
            <FloatingActions subject={subject} armed={actionsArmed} />
          </FloatingActionsCell>
          {hasDragHandle && (
            <DragHandle
              ref={dragHandleRef}
              type='button'
              title={`Rearrange ${title}`}
              {...attributes}
              {...listeners}
            >
              <FaGripVertical />
            </DragHandle>
          )}
        </ActionWrapper>
      );
    },
  ),
);

SidebarItemTitle.displayName = 'SidebarItemTitle';

const lift = keyframes`
  from {
    box-shadow: var(--aw-box-shadow-start);
    scale: 0.9;
  } to {
    box-shadow: var(--aw-box-shadow-end);
    scale: 1;
  }
`;

const DragHandle = styled(IconButton)`
  align-self: center;
  flex-shrink: 0;
  cursor: grab;
  color: ${p => p.theme.colors.textLight};

  &:active {
    cursor: grabbing;
  }
`;

/** Wraps the resource glyph; sized to line up with the svg class icons. */
const GlyphSlot = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.9rem;
  line-height: 1;
`;

/** Same width as expand control so class icons line up with carets. */
const LeadingSlot = styled.span`
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 1.5rem;
`;

const TreeRowTitle = styled.span`
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`;

/** Same box model as {@link SideBarItem}: padded cell for the 1.5rem leading slot. */
const ExpandToggleButton = styled.button`
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  min-height: ${p => p.theme.margin * 0.5 + 1}rem;
  width: calc(1.5rem + 0.4rem);
  margin: 0;
  padding: 0.2rem;
  border: none;
  border-radius: ${p => p.theme.radius};
  background: transparent;
  cursor: pointer;
  color: ${p => p.theme.colors.main};

  @media (hover: hover) {
    &:hover {
      background-color: ${p => p.theme.colors.bg1};
    }
  }

  &:active {
    background-color: ${p => p.theme.colors.bg2};
  }

  &:focus-visible {
    outline: 2px solid ${p => p.theme.colors.main};
    outline-offset: 1px;
  }
`;

const ExpandCaret = styled(FaCaretRight)<{ $open: boolean }>`
  flex-shrink: 0;
  transition: transform ${p => p.theme.animation.duration} ease-in-out;
  transform: rotate(${p => (p.$open ? '90deg' : '0deg')});
  font-size: 0.8rem;
`;

const GlyphWithCaret = styled.span`
  position: relative;
  color: ${p => p.theme.colors.textLight};
  display: inline-flex;
  align-items: center;
  justify-content: center;
`;

/** The caret on a row's icon: a small disc in its bottom-right corner. */
const CaretBadge = styled.span`
  position: absolute;
  right: -0.3rem;
  bottom: -0.25rem;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 0.7rem;
  height: 0.7rem;
  border-radius: 50%;
  background-color: ${p => p.theme.colors.bg};
  transform-origin: center;
  transition: transform ${p => p.theme.animation.duration} ease-out;
  pointer-events: none;
  color: ${p => p.theme.colors.main};

  ${ExpandCaret} {
    font-size: 0.55rem;
  }
`;

const ResourceTreeRow = styled(SideBarItem)`
  flex: 1;
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  align-self: stretch;
`;

const FloatingActionsCell = styled.span`
  align-self: center;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
`;

const DragPreview = styled(SideBarItem)`
  --aw-box-shadow-start: 0 0 0 0px rgba(0, 0, 0, 0.1);
  --aw-box-shadow-end:
    0 0 0 1px ${p => p.theme.colors.main}, ${p => p.theme.boxShadowSoft};
  animation: ${lift} 0.2s ease-in-out forwards;
  background-color: ${p => p.theme.colors.bg};
  pointer-events: none;
  height: 100%;
`;

const ActionWrapper = styled.div`
  box-sizing: border-box;
  display: flex;
  align-items: stretch;
  width: 100%;
  min-width: 0;
  gap: 0;
  ${floatingHoverStyles}
  border-radius: ${p => p.theme.radius};

  &:focus-within,
  &:hover {
    ${CaretBadge} {
      transform: scale(1.35);
    }
  }

  @media (hover: hover) {
    ${ExpandToggleButton}:hover ${CaretBadge} {
      transform: scale(1.6);
    }
  }
`;
