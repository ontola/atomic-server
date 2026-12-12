import { tableTheme } from '../../theme.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
} from 'react';
import { styled } from 'styled-components';
import {
  CursorMode,
  TableEvent,
  useTableEditorContext,
} from './TableEditorContext.js';
import { FaEllipsis, FaUpRightAndDownLeftFromCenter } from 'react-icons/fa6';
import { ghostButtonStyles } from '@tomic/ui/components/Button';
import { isInMultiSelection } from './helpers/selectionBounds.js';
import { IconButton } from '@tomic/ui/components/IconButton/IconButton';
import { KeyboardInteraction } from './helpers/keyboardHandlers.js';
import { CSSVar } from '@tomic/ui/helpers/CSSVar';
import { useTableHost } from '../../host.js';

export const CELL_WIDTH = new CSSVar('table-cell-width');

export enum CellAlign {
  Start = 'flex-start',
  End = 'flex-end',
  Center = 'center',
}

export interface CellProps {
  rowIndex: number;
  columnIndex: number;
  className?: string;
  disabled?: boolean;
  align?: CellAlign;
  role?: string;
  /** Supplementary position/context info (e.g. "name, row 1"). Exposed as
   * `aria-description`, NOT `aria-label` — an aria-label would override the
   * cell's own content as its accessible name, hiding the actual value from
   * both screen readers and role-based queries. */
  ariaDescription?: string;
  onClearCell?: () => void;
  onEnterEditModeWithCharacter?: (key: string) => void;
  onEditNextRow?: () => void;
  onContextMenu?: (e: React.MouseEvent<HTMLDivElement>) => void;
}

interface IndexCellProps extends CellProps {
  onExpand: (rowIndex: number) => void;
  /** The trailing draft row has no resource yet, so it has no menu to open. */
  isDraftRow?: boolean;
  /** Rendered before the expand button, e.g. a row-select tick box. */
  Extra?: React.ComponentType<{ index: number }>;
  /**
   * Rendered in the gutter at the start of the row, left of the row number —
   * where a row-scoped affordance belongs (the table view hangs its comment
   * bubble here). See {@link FancyTableProps.RowHeaderAddonComponent}.
   */
  RowHeaderAddonComponent?: React.ComponentType<{ rowIndex: number }>;
}

export function Cell({
  rowIndex,
  columnIndex,
  className,
  children,
  disabled,
  align,
  role,
  ariaDescription,
  onEnterEditModeWithCharacter = () => undefined,
  onEditNextRow,
  onContextMenu,
}: React.PropsWithChildren<CellProps>): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);

  const [markEnterEditMode, setMarkEnterEditMode] = useState(false);

  const {
    readOnly,
    mouseDown,
    selectedRow,
    selectedColumn,
    multiSelectCornerRow,
    multiSelectCornerColumn,
    cursorMode,
    setActiveCell,
    setMultiSelectCorner,
    updateActiveCellRef,
    updateMultiSelectCornerCellRef,
    setCursorMode,
    registerEventListener,
    disabledKeyboardInteractions,
    setMouseDown,
    openSelectionMenu,
  } = useTableEditorContext();

  const isActive = rowIndex === selectedRow && columnIndex === selectedColumn;
  const isActiveCorner =
    rowIndex === multiSelectCornerRow &&
    columnIndex === multiSelectCornerColumn;

  const inMultiSelection = isInMultiSelection(
    cursorMode,
    selectedRow,
    selectedColumn,
    multiSelectCornerRow,
    multiSelectCornerColumn,
    rowIndex,
    columnIndex,
  );

  // Right-clicking inside a multi-cell selection acts on all of it, so it
  // opens the selection's own menu rather than the cell's.
  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (inMultiSelection) {
        openSelectionMenu(e);

        return;
      }

      onContextMenu?.(e);
    },
    [inMultiSelection, openSelectionMenu, onContextMenu],
  );

  const handleMouseUp = useCallback(() => {
    setMouseDown(false);
  }, [setMouseDown]);

  const handleMouseEnter = useCallback(() => {
    // Drag-select: only enter MultiSelect when the mouse leaves the
    // initially-clicked cell while still held. Without the diff-check, the
    // mouseenter that fires *during the initial mousedown* (e.g. the way
    // playwright dispatches click sequences in newer versions) leaves the
    // cell in MultiSelect mode after a plain click, so no Visual-mode
    // keyboard handler — Enter, character-typing, arrows — fires.
    if (
      mouseDown &&
      !disabled &&
      selectedRow !== undefined &&
      selectedColumn !== undefined &&
      (rowIndex !== selectedRow || columnIndex !== selectedColumn)
    ) {
      setMultiSelectCorner(rowIndex, columnIndex);
      setCursorMode(CursorMode.MultiSelect);
    }
  }, [
    mouseDown,
    disabled,
    rowIndex,
    columnIndex,
    selectedRow,
    selectedColumn,
    setMultiSelectCorner,
    setCursorMode,
  ]);

  const shouldEnterEditMode = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement;

      if (target.tagName === 'INPUT' || target.tagName === 'BUTTON') {
        // If the user clicked on an input don't enter edit mode. (Necessary for normal checkbox behavior)
        return false;
      }

      // Enter edit mode when clicking on a higlighted cell, except when it's the index column.
      return isActive && columnIndex !== 0;
    },
    [isActive, columnIndex],
  );

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if ((e.target as Element).closest('button')) {
        return;
      }

      if (disabledKeyboardInteractions.has(KeyboardInteraction.ExitEditMode)) {
        return;
      }

      // A right-click inside the selection must not collapse it: the context
      // menu that follows is for the whole selection.
      if (e.button === 2 && inMultiSelection) {
        return;
      }

      setMouseDown(true);

      // Stop the browser starting its own text selection for this drag.
      // `user-select: none` on the cell is not enough: it governs what can be
      // selected, not whether a drag begins, so dragging across cells still
      // paints a native selection over the grid (and, in the desktop webview,
      // leaves it behind after mouseup). Not called when entering Edit mode
      // below, where selecting text is the point.
      if (cursorMode !== CursorMode.Edit) {
        e.preventDefault();
      }

      // A filler cell has Infinity coordinates and can't belong to a range.
      if (columnIndex === Infinity || rowIndex === Infinity) {
        setActiveCell(undefined, undefined);
        setCursorMode(CursorMode.Visual);

        return;
      }

      if (
        e.shiftKey &&
        selectedRow !== undefined &&
        selectedColumn !== undefined
      ) {
        e.stopPropagation();
        setCursorMode(CursorMode.MultiSelect);
        setMultiSelectCorner(rowIndex, columnIndex);

        return;
      }

      if (!readOnly && shouldEnterEditMode(e)) {
        setMarkEnterEditMode(true);

        return;
      }

      if (isActive && cursorMode === CursorMode.Edit) {
        return;
      }

      setCursorMode(CursorMode.Visual);
      setActiveCell(rowIndex, columnIndex);
    },
    [
      readOnly,
      setActiveCell,
      selectedRow,
      selectedColumn,
      columnIndex,
      shouldEnterEditMode,
      cursorMode,
      isActive,
      inMultiSelection,
      disabledKeyboardInteractions,
      setCursorMode,
      setMouseDown,
      setMultiSelectCorner,
      rowIndex,
    ],
  );

  const handleClick = useCallback(() => {
    if (disabledKeyboardInteractions.has(KeyboardInteraction.ExitEditMode)) {
      return;
    }

    if (markEnterEditMode) {
      setMultiSelectCorner(undefined, undefined);
      setMouseDown(false);

      setCursorMode(CursorMode.Edit);
      setMarkEnterEditMode(false);
    }
  }, [
    markEnterEditMode,
    disabledKeyboardInteractions,
    setMultiSelectCorner,
    setMouseDown,
    setCursorMode,
  ]);

  useLayoutEffect(() => {
    if (!ref.current) {
      return;
    }

    if (isActiveCorner) {
      updateMultiSelectCornerCellRef(ref.current);
    }
  }, [isActiveCorner, updateMultiSelectCornerCellRef]);

  useEffect(() => {
    if (!ref.current) {
      return;
    }

    if (isActive) {
      // Editors can own focus in a portal. A computed cell has no editor,
      // so tabbing there can leave focus on the document body.
      if (
        (cursorMode !== CursorMode.Edit ||
          document.activeElement === document.body) &&
        !ref.current.contains(document.activeElement)
      ) {
        ref.current.focus({ preventScroll: true });
      }

      updateActiveCellRef(ref.current);

      const unregisters = [
        registerEventListener(
          TableEvent.EnterEditModeWithCharacter,
          onEnterEditModeWithCharacter,
        ),
        registerEventListener(TableEvent.InteractionsFired, interactions => {
          if (
            interactions.includes(KeyboardInteraction.EditNextRow) &&
            isActive
          ) {
            onEditNextRow?.();
          }
        }),
      ];

      return () => {
        for (const unregister of unregisters) {
          unregister();
        }
      };
    }
  }, [
    isActive,
    cursorMode,
    onEnterEditModeWithCharacter,
    onEditNextRow,
    updateActiveCellRef,
    registerEventListener,
  ]);

  return (
    <CellWrapper
      index={columnIndex}
      aria-colindex={columnIndex + 1}
      ref={ref}
      disabled={disabled}
      role={role ?? 'gridcell'}
      aria-description={ariaDescription}
      className={className}
      allowUserSelect={cursorMode === CursorMode.Edit}
      align={align}
      tabIndex={isActive ? 0 : -1}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onClick={handleClick}
      onMouseEnter={handleMouseEnter}
      onContextMenu={handleContextMenu}
    >
      {children}
    </CellWrapper>
  );
}

export function IndexCell({
  children,
  onExpand,
  isDraftRow,
  Extra,
  RowHeaderAddonComponent,
  ...props
}: React.PropsWithChildren<IndexCellProps>): JSX.Element {
  const { markings } = useTableEditorContext();
  const { rowMenuLabel, openResourceLabel } = useTableHost();

  const marking = markings.get(props.rowIndex);

  return (
    <StyledIndexCell role='rowheader' {...props} hasMarking={!!marking}>
      <AddonSlot>
        {Extra && <Extra index={props.rowIndex} />}
        {RowHeaderAddonComponent && (
          <RowHeaderAddonComponent rowIndex={props.rowIndex} />
        )}
        {props.onContextMenu && !isDraftRow && (
          <RowMenuButton
            type='button'
            title={rowMenuLabel}
            data-row-menu
            // The header cell selects itself on mouse down; opening a menu shouldn't.
            onMouseDown={e => e.stopPropagation()}
            onClick={e => {
              e.stopPropagation();
              props.onContextMenu?.(
                e as unknown as React.MouseEvent<HTMLDivElement>,
              );
            }}
          >
            <FaEllipsis />
          </RowMenuButton>
        )}
      </AddonSlot>
      <IconButton
        title={openResourceLabel}
        onClick={() => onExpand(props.rowIndex)}
      >
        <FaUpRightAndDownLeftFromCenter />
      </IconButton>
      {marking ? marking : <IndexNumber>{children}</IndexNumber>}
    </StyledIndexCell>
  );
}

const IndexNumber = styled.span``;

/* The right-click menu, for a pointer that has no right button: only shown
 * where nothing hovers. Same menu a right-click on the row opens. */
const RowMenuButton = styled.button`
  ${ghostButtonStyles}
  display: none;
  padding: 0.2rem;

  @media (hover: none) {
    display: inline-flex;
  }
`;

/**
 * Holds the gutter affordance at the start of the row. It keeps its box even
 * when empty, so a row number never shifts sideways as the affordance appears
 * and disappears on hover.
 */
const AddonSlot = styled.span`
  margin-inline-end: auto;
  display: flex;
  align-items: center;
  gap: ${p => tableTheme(p.theme).size(1)};
`;

/* The addon's buttons (`data-row-affordance`) are
 * row-scoped and are revealed from the row itself (see TableRow); only the
 * expand button is shown and hidden by this cell's own hover rules. */
const StyledIndexCell = styled(Cell)<{ hasMarking: boolean }>`
  justify-content: flex-end !important;
  /* Tighter than a data cell: the gutter fits two controls side by side. */
  padding-inline: 0.25rem;
  gap: ${p => tableTheme(p.theme).size(1)};
  color: ${p => tableTheme(p.theme).colors.textLight};

  /* The row-select tick box sits in the slot pinned left, so it doesn't move
     when the number swaps for the expand button under a hovering or tapping
     pointer. */
  & [data-row-select] {
    display: flex;
    align-items: center;
  }

  & [data-row-select]:not([data-active='true']) {
    display: none;
  }

  /* No hover on touch: without this there'd be no way to start selecting. */
  @media (hover: none) {
    & [data-row-select] {
      display: flex !important;
    }
  }

  &:hover [data-row-select],
  &:focus-within [data-row-select] {
    display: flex;
  }

  /* Only the expand button: the tick box and the addon's buttons live in the
     slot and are shown by their own rules. */
  & > button {
    display: none;
  }

  &:hover ${IndexNumber}, &:is(:focus, :has(> button:focus)) ${IndexNumber} {
    display: none;
  }

  &:not([data-hasmarking='true']):hover > button,
  &:not([data-hasmarking='true']):is(:focus, :has(> button:focus)) > button {
    display: ${p => (p.hasMarking ? 'none' : 'block')};
  }
`;

export interface CellWrapperProps {
  align?: CellAlign;
  allowUserSelect?: boolean;
  disabled?: boolean;
  index: number;
}

export const CellWrapper = styled.div.attrs<CellWrapperProps>(p => ({
  style: {
    [CELL_WIDTH.raw]: `var(--cell-width-${p.index})`,
  } as Record<string, string>,
}))`
  background-color: ${p =>
    p.disabled
      ? tableTheme(p.theme).colors.bg1
      : tableTheme(p.theme).colors.bg};
  cursor: ${p => (p.disabled ? 'not-allowed' : 'pointer')};
  display: flex;
  width: 100%;
  justify-content: ${p => p.align ?? 'flex-start'};
  align-items: center;
  user-select: ${p => (p.allowUserSelect ? 'text' : 'none')};
  padding-inline: var(--table-inner-padding);
  white-space: nowrap;
  text-overflow: ellipsis;
  position: relative;
  outline: none;
`;
