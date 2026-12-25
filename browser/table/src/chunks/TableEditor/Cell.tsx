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
  onExpand?: (rowIndex: number) => void;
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
    <StyledIndexCell role='rowheader' {...props}>
      <RowActions
        // Let the buttons handle Enter and Space without also editing the
        // active cell. Escape still belongs to the enclosing panel or editor.
        onKeyDown={event => {
          if (event.key !== 'Escape') event.stopPropagation();
        }}
        onPaste={event => event.stopPropagation()}
      >
        <span>{Extra && <Extra index={props.rowIndex} />}</span>
        <span>
          {RowHeaderAddonComponent && (
            <RowHeaderAddonComponent rowIndex={props.rowIndex} />
          )}
        </span>
        {props.onContextMenu && !isDraftRow && (
          <RowMenuButton
            type='button'
            tabIndex={0}
            title={rowMenuLabel}
            data-row-menu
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
        {marking || isDraftRow || !onExpand ? (
          <IndexNumber>{marking ?? children}</IndexNumber>
        ) : (
          <OpenRow
            type='button'
            tabIndex={0}
            title={openResourceLabel}
            aria-label={`${openResourceLabel} ${props.rowIndex + 1}`}
            onClick={() => onExpand(props.rowIndex)}
          >
            <FaUpRightAndDownLeftFromCenter aria-hidden />
            {children}
          </OpenRow>
        )}
      </RowActions>
    </StyledIndexCell>
  );
}

const StyledIndexCell = styled(Cell)`
  && {
    padding-inline: 0;
  }
  color: ${p => tableTheme(p.theme).colors.textLight};
`;

// Each slot keeps its hit area even if its control is hidden. The buttons
// explicitly set tabIndex so WebKit on macOS includes them in Tab navigation.
const RowActions = styled.div`
  display: grid;
  grid-template-columns:
    var(--table-select-width) 2.5rem var(--table-menu-width)
    minmax(0, 1fr);
  width: 100%;
  height: 100%;

  & > span {
    display: grid;
    min-width: 0;
  }

  & button:not([role='checkbox']):focus-visible {
    outline-offset: -2px;
  }
`;

const RowMenuButton = styled.button`
  ${ghostButtonStyles}
  display: none;
  padding: 0;
  justify-content: center;

  @media (hover: none), (pointer: coarse) {
    display: inline-flex;
  }
`;

const IndexNumber = styled.span`
  grid-column: -2;
  align-items: center;
  justify-content: end;
  padding-inline-end: var(--table-inner-padding);
  font-variant-numeric: tabular-nums;
`;

const OpenRow = styled.button`
  ${ghostButtonStyles}
  grid-column: -2;
  justify-content: flex-end;
  gap: 0.18rem;
  padding: 0 var(--table-inner-padding) 0 0;
  font: inherit;
  font-variant-numeric: tabular-nums;

  svg {
    font-size: 0.7rem;
    opacity: 0;
  }

  &:hover,
  &:focus-visible {
    text-decoration: underline;
    text-underline-offset: 0.15em;

    svg {
      opacity: 1;
    }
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
      : `var(--table-row-bg, ${tableTheme(p.theme).colors.bg})`};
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
