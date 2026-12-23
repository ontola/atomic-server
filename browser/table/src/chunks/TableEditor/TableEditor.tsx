import { tableTheme } from '../../theme.js';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { styled } from 'styled-components';
import { List, type RowComponentProps } from 'react-window';
import { AutoSizer } from 'react-virtualized-auto-sizer';
import { Cell, IndexCell } from './Cell.js';
import { TableRow } from './TableRow.js';
import { TableHeader, TableHeadingComponent } from './TableHeader.js';
import { useCellSizes } from './hooks/useCellSizes.js';
import {
  CursorMode,
  TableEditorContextProvider,
  useTableEditorContext,
} from './TableEditorContext.js';
import { useTableEditorKeyboardNavigation } from './hooks/useTableEditorKeyboardNavigation.js';
import { ActiveCellIndicator } from './ActiveCellIndicator.js';
import { ScrollArea, ScrollViewPort } from '@tomic/ui/components/ScrollArea';
import { useCopyCommand } from './hooks/useCopyCommand.js';
import {
  CellIndex,
  CellPasteData,
  ColumnReorderHandler,
  CopyValue,
} from './types.js';
import { useGetSelectedCells } from './hooks/useGetSelectedCells.js';
import { useClearCommands } from './hooks/useClearCommands.js';
import { usePasteCommand } from './hooks/usePasteCommand.js';
import { useEmbeddedInput } from './hooks/useEmbeddedInput.js';
import { DndWrapper } from './DndWrapper.js';
import { VisuallyHidden } from '@tomic/ui/components/VisuallyHidden';
import { useTableHost } from '../../host.js';
import { useClickAwayListener } from '@tomic/ui/hooks/useClickAwayListener';
import { KeyboardInteraction } from './helpers/keyboardHandlers.js';
import { useAvailableHeight } from './hooks/useAvailableHeight.js';
import { keepActiveRowInView } from './helpers/keepActiveRowInView.js';

/**
 * Stable no-op defaults avoid telling every row that its callbacks changed
 * when the table only moved its cursor.
 */
const noopResize = (_sizes: number[]) => undefined;

const NAVIGATION_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
]);

export interface FancyTableProps<T> {
  readOnly?: boolean;
  columns: T[];
  itemCount: number;
  columnSizes?: number[];
  children: (props: { index: number }) => JSX.Element;
  rowHeight?: number;
  columnToKey: (column: T) => string;
  labelledBy: string;
  /**
   * The rows are still being fetched. Shows a spinner and `aria-busy` so
   * assistive tech, and tests, can tell a loading grid from a settled one:
   * the placeholder row is drawn before the collection answers, so "a row is
   * visible" no longer means "the data has arrived".
   */
  busy?: boolean;
  onUndoCommand?: () => void;
  onClearRow?: (index: number) => void;
  onClearCells?: (cells: CellIndex<T>[]) => void;
  onCopyCommand?: (cells: CellIndex<T>[]) => Promise<CopyValue[][]>;
  onPasteCommand?: (pasteData: CellPasteData<T>[]) => void;
  onCellResize?: (sizes: number[]) => void;
  onColumnReorder?: ColumnReorderHandler;
  onRowExpand?: (index: number) => void;
  /** Right-click on a row's header cell or on the filler cell after its last column. */
  onRowContextMenu?: (index: number, e: React.MouseEvent) => void;
  /**
   * The menu for right-clicking a multi-cell selection (shift+click or drag).
   * Rendered while that menu is open; `cells` is what the selection covers.
   */
  renderCellSelectionMenu?: (args: {
    cells: CellIndex<T>[];
    point: { x: number; y: number };
    onClose: () => void;
  }) => React.ReactNode;
  /** Rendered in each row's header cell, before the expand button. */
  RowHeaderExtra?: React.ComponentType<{ index: number }>;
  /** See {@link TableCommands.insertRowBelow}. */
  onInsertRowBelow?: (index: number) => boolean;
  /** Fires when the active cell moves (both indexes `undefined` when the
   * selection clears or the table unmounts). Column index 0 is the row
   * header; data columns start at 1. Used for e.g. presence announcing. */
  onSelectedCellChange?: (
    row: number | undefined,
    column: number | undefined,
  ) => void;
  /**
   * Resets a row's editor state when a different logical row takes its index.
   * This does not preserve mounted editors when rows move between indexes.
   */
  itemKey?: (index: number) => string;
  /**
   * Rendered in every row's gutter, at the start of the row header cell. The
   * grid knows nothing about rows beyond their index, so a view that can map an
   * index to a resource passes a component here to hang a per-row affordance
   * off the row — the table view uses it for the comment bubble. Mount a stable
   * component type: a new one on every render remounts it for every visible row.
   */
  RowHeaderAddonComponent?: React.ComponentType<{ rowIndex: number }>;
  HeadingComponent: TableHeadingComponent<T>;
  NewColumnButtonComponent: React.ComponentType;
  /**
   * Rendered as a row under the last row, aligned to the columns. The list
   * scrolls inside its own box, so this stays in view while the rows move —
   * and scrolls sideways with them, keeping each cell under its column.
   *
   * It is handed the same columns the grid renders, so the two can't disagree
   * about how many cells a row has.
   */
  FooterComponent?: React.ComponentType<{ columns: T[] }>;
  ref?: React.RefObject<HTMLDivElement | null>;
}

interface VirtualRowData {
  renderCells: FancyTableProps<unknown>['children'];
  itemCount: number;
  readOnly: boolean;
  onRowExpand?: (index: number) => void;
  itemKey?: FancyTableProps<unknown>['itemKey'];
  RowHeaderExtra?: FancyTableProps<unknown>['RowHeaderExtra'];
  onRowContextMenu?: FancyTableProps<unknown>['onRowContextMenu'];
  RowHeaderAddonComponent?: FancyTableProps<unknown>['RowHeaderAddonComponent'];
}

/**
 * The component type handed to react-window must stay fixed. A useCallback
 * component becomes a new type when its render callback or row count changes,
 * remounting editors and discarding text typed during a collection refresh.
 * Current values travel through rowProps; only a changed logical key resets
 * the row at this index.
 */
function VirtualTableRow({
  index,
  style,
  ariaAttributes,
  renderCells,
  itemCount,
  readOnly,
  onRowExpand,
  itemKey,
  RowHeaderExtra,
  onRowContextMenu,
  RowHeaderAddonComponent,
}: RowComponentProps<VirtualRowData>): JSX.Element {
  // The list's native role is listitem; this content is a grid row instead.
  const { role: _role, ...gridAria } = ariaAttributes;

  return (
    <TableRow
      key={itemKey?.(index) ?? index}
      {...gridAria}
      style={style}
      role='row'
      aria-rowindex={index + 2}
    >
      <IndexCell
        rowIndex={index}
        columnIndex={0}
        onExpand={onRowExpand}
        isDraftRow={!readOnly && index === itemCount - 1}
        Extra={RowHeaderExtra}
        onContextMenu={onRowContextMenu && (e => onRowContextMenu(index, e))}
        RowHeaderAddonComponent={RowHeaderAddonComponent}
      >
        {index + 1}
      </IndexCell>
      {renderCells({ index })}
      <Cell
        rowIndex={Infinity}
        columnIndex={Infinity}
        disabled
        onContextMenu={e => onRowContextMenu?.(index, e)}
      />
    </TableRow>
  );
}

type OnScroll = Parameters<
  React.ComponentProps<typeof ActiveCellIndicator>['setOnScroll']
>[0];

export function FancyTable<T>({
  rowHeight = 40,
  readOnly = false,
  ...props
}: FancyTableProps<T>): JSX.Element {
  return (
    <TableEditorContextProvider readOnly={readOnly}>
      <FancyTableInner rowHeight={rowHeight} {...props} />
    </TableEditorContextProvider>
  );
}

function FancyTableInner<T>({
  children,
  columns,
  itemCount,
  rowHeight,
  columnSizes,
  columnToKey,
  labelledBy,
  busy = false,
  onCellResize = noopResize,
  onClearCells,
  onClearRow,
  onCopyCommand,
  onUndoCommand,
  onPasteCommand,
  onColumnReorder,
  onRowExpand,
  RowHeaderExtra,
  onRowContextMenu,
  renderCellSelectionMenu,
  onInsertRowBelow,
  onSelectedCellChange,
  itemKey,
  RowHeaderAddonComponent,
  HeadingComponent,
  NewColumnButtonComponent,
  FooterComponent,
}: FancyTableProps<T>): JSX.Element {
  const { LoadingIndicator: Spinner } = useTableHost();
  const ariaUsageId = useId();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const {
    listRef,
    tableRef,
    setCursorMode,
    setMultiSelectCorner,
    exitEditMode,
    emitInteractionsFired,
    cursorMode,
    disabledKeyboardInteractions,
    readOnly,
    selectedRow,
    selectedColumn,
    selectionMenuPoint,
    closeSelectionMenu,
  } = useTableEditorContext();
  const getSelectedCells = useGetSelectedCells(columns);

  // What the selection covered when its context menu opened. Clicking into a
  // dialog the menu opens collapses the live selection, which must not shrink
  // what the menu acts on.
  const [menuCells, setMenuCells] = useState<CellIndex<T>[]>();

  if (selectionMenuPoint && !menuCells) {
    setMenuCells(getSelectedCells());
  } else if (!selectionMenuPoint && menuCells) {
    setMenuCells(undefined);
  }

  const previousCursorMode = useRef(cursorMode);

  const [onScroll, setOnScroll] = useState<OnScroll>(() => undefined);

  const { templateColumns, contentRowWidth, resizeCell } = useCellSizes(
    columnSizes,
    columns,
    onCellResize,
    itemCount,
  );

  const handleClickOutside = useCallback(() => {
    if (disabledKeyboardInteractions.has(KeyboardInteraction.ExitEditMode)) {
      return;
    }

    setCursorMode(CursorMode.Visual);
  }, [disabledKeyboardInteractions, setCursorMode]);

  useClickAwayListener([tableRef], handleClickOutside, true);

  useAvailableHeight(tableRef, headerRef);

  const triggerCopyCommand = useCopyCommand(columns, onCopyCommand);
  const { triggerPaste, pasteData } = usePasteCommand(
    columns,
    readOnly || cursorMode === CursorMode.Edit ? undefined : onPasteCommand,
  );
  useEmbeddedInput(tableRef, pasteData, triggerCopyCommand);

  const tableCommands = useMemo(
    () => ({
      copy: triggerCopyCommand,
      undo: onUndoCommand,
      expand: onRowExpand,
      insertRowBelow: onInsertRowBelow,
    }),
    [triggerCopyCommand, onUndoCommand, onRowExpand, onInsertRowBelow],
  );

  const handleKeyDown = useTableEditorKeyboardNavigation(
    columns.length,
    itemCount,
    tableRef,
    headerRef,
    tableCommands,
  );

  // Escape leaves an editing cell, handled in the capture phase on the table
  // itself — the outermost ancestor of every cell editor and popover — so it
  // fires before any input can `stopPropagation` or a native `popover=auto`
  // can run its own Escape dismiss. `preventDefault` cancels that native
  // dismiss so focus handling stays ours. Switching to Visual unmounts the
  // editor; the `Edit -> Visual` layout effect above then focuses the table,
  // after the unmount, so there's no focus race to fight.
  const handleEscapeCapture = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      // A portal bubbles through the React tree even outside the grid DOM.
      // Let the popup handle Escape before the surrounding editor does.
      if (
        e.key !== 'Escape' ||
        e.defaultPrevented ||
        e.nativeEvent.isComposing ||
        !e.currentTarget.contains(e.target as Node)
      ) {
        return;
      }

      if (cursorMode === CursorMode.MultiSelect) {
        e.preventDefault();
        e.stopPropagation();
        setMultiSelectCorner(undefined, undefined);
        setCursorMode(CursorMode.Visual);
      } else if (
        cursorMode === CursorMode.Edit &&
        // Editors that render their own surface (Markdown's Dialog, JSON's
        // inline editor) opt out via this flag and handle Escape themselves.
        !disabledKeyboardInteractions.has(KeyboardInteraction.ExitEditMode)
      ) {
        e.preventDefault();
        e.stopPropagation();
        // First, so an editor that stores on close knows this close is a
        // cancel and keeps the stored value.
        emitInteractionsFired([KeyboardInteraction.ExitEditMode]);
        exitEditMode();
      }
    },
    [
      cursorMode,
      setCursorMode,
      setMultiSelectCorner,
      disabledKeyboardInteractions,
      exitEditMode,
      emitInteractionsFired,
    ],
  );

  // The opt-out above is only ever set *while* such a surface is open. Once it
  // clears, the editor that asked to own Escape is gone — and a grid left in
  // Edit mode with nothing to edit swallows every arrow key, which is what
  // made those cells need a second Escape before the cursor would move again.
  // Leaving Edit mode here keeps "the surface is closed" and "the grid is
  // navigable" from drifting apart, whichever way the surface was dismissed:
  // Escape, a click away, or picking a value.
  const editorOwnsEscape = disabledKeyboardInteractions.has(
    KeyboardInteraction.ExitEditMode,
  );
  const editorOwnedEscape = useRef(editorOwnsEscape);

  useEffect(() => {
    if (
      editorOwnedEscape.current &&
      !editorOwnsEscape &&
      cursorMode === CursorMode.Edit
    ) {
      exitEditMode();
    }

    editorOwnedEscape.current = editorOwnsEscape;
  }, [editorOwnsEscape, cursorMode, exitEditMode]);

  useLayoutEffect(() => {
    if (
      previousCursorMode.current === CursorMode.Edit &&
      cursorMode === CursorMode.Visual &&
      selectedRow !== undefined &&
      selectedColumn !== undefined
    ) {
      tableRef.current?.focus({ preventScroll: true });
    }

    previousCursorMode.current = cursorMode;
  }, [cursorMode, selectedColumn, selectedRow, tableRef]);

  // Safety net for the same class of bug on the focus side: an editor surface
  // that unmounts can drop focus on `<body>` (a dialog restoring focus to a
  // button that no longer exists, for instance), and keystrokes then reach
  // nothing. While the grid still owns a selected cell, take the arrow keys —
  // only when focus is genuinely nowhere, never from another focused widget —
  // and hand focus back to the grid so the next key arrives normally. Only
  // navigation: a stray character should not start an edit from off-grid.
  useEffect(() => {
    if (cursorMode === CursorMode.Edit) {
      return;
    }

    if (selectedRow === undefined || selectedColumn === undefined) {
      return;
    }

    const handleOrphanedKey = (e: KeyboardEvent) => {
      if (!NAVIGATION_KEYS.has(e.key)) {
        return;
      }

      const active = document.activeElement;

      if (
        active &&
        active !== document.body &&
        active !== document.documentElement
      ) {
        return;
      }

      handleKeyDown(e);
    };

    document.addEventListener('keydown', handleOrphanedKey);

    return () => {
      document.removeEventListener('keydown', handleOrphanedKey);
    };
  }, [cursorMode, selectedRow, selectedColumn, handleKeyDown]);

  useClearCommands(columns, onClearRow, onClearCells);

  const emitSelectedCellChange = useEffectEvent(
    (row: number | undefined, column: number | undefined) =>
      onSelectedCellChange?.(row, column),
  );

  useEffect(() => {
    emitSelectedCellChange(selectedRow, selectedColumn);
  }, [selectedRow, selectedColumn]);

  // Retract the selection announcement when the grid unmounts (e.g. a
  // switch to the kanban/calendar view) — there's no cell to sit on.
  useEffect(() => () => emitSelectedCellChange(undefined, undefined), []);

  const rowProps = useMemo<VirtualRowData>(
    () => ({
      renderCells: children,
      onRowExpand,
      itemCount,
      readOnly,
      itemKey,
      RowHeaderExtra,
      onRowContextMenu,
      RowHeaderAddonComponent,
    }),
    [
      children,
      onRowExpand,
      itemCount,
      readOnly,
      itemKey,
      RowHeaderExtra,
      onRowContextMenu,
      RowHeaderAddonComponent,
    ],
  );

  // Render the StyledList (react-window) directly — NOT wrapped in a
  // `useCallback`'d component. A wrapper component's identity changes whenever
  // the row count or props change, and `<Wrapper/>`
  // with a new function type makes React unmount + remount `StyledList`,
  // which resets react-window's scrollTop to 0. That's invisible while all
  // rows fit the viewport, but once the list has scrolled to follow the active
  // cell, the remount snaps it back to the top — throwing the active cell off
  // screen, where it's virtualized out and stops receiving keystrokes (so
  // rapid Enter-entry silently stops adding rows). Rendering the stable
  // `StyledList` type means only its props update; scroll position is kept.
  // The grid shrinks for a phone's on-screen keyboard; keep the edited row
  // rendered, or its editor unmounts and the keyboard closes again (#2943).
  const handleListResize = useCallback(
    (size: { height: number }, prevSize: { height: number }) =>
      keepActiveRowInView(listRef.current?.element, {
        editing: cursorMode === CursorMode.Edit,
        selectedRow,
        rowHeight: rowHeight!,
        height: size.height,
        previousHeight: prevSize.height,
      }),
    [listRef, cursorMode, selectedRow, rowHeight],
  );

  const renderList = useCallback(
    ({ height }: { height: number | undefined }) => (
      <StyledList
        style={{ height: height ?? 0, width: '100%' }}
        rowHeight={rowHeight!}
        rowCount={itemCount}
        rowProps={rowProps}
        defaultHeight={height ?? 0}
        overscanCount={4}
        onScroll={() => {
          onScroll({ scrollUpdateWasRequested: false });
        }}
        listRef={listRef}
        onResize={handleListResize}
        rowComponent={VirtualTableRow}
      />
    ),
    [rowHeight, itemCount, rowProps, listRef, onScroll, handleListResize],
  );

  return (
    <DndWrapper>
      <VisuallyHidden id={ariaUsageId}>
        <p>
          Use arrow keys to move and Shift with arrow keys to select a range.
        </p>
        {!readOnly && (
          <p>
            Press Enter to edit. Tab and Shift+Tab move between cells. Escape
            cancels the edit.
          </p>
        )}
      </VisuallyHidden>
      <Table
        aria-labelledby={labelledBy}
        aria-busy={busy}
        aria-rowcount={itemCount}
        aria-colcount={columns.length + 2}
        aria-describedby={ariaUsageId}
        role='grid'
        gridTemplateColumns={templateColumns}
        contentRowWidth={contentRowWidth}
        rowHeight={rowHeight!}
        tabIndex={0}
        onKeyDownCapture={handleEscapeCapture}
        onKeyDown={handleKeyDown}
        onPaste={triggerPaste}
        totalContentHeight={itemCount * rowHeight!}
        columnSizes={columnSizes ?? []}
        ref={tableRef}
      >
        <RelativeScrollArea ref={scrollerRef} type='hover'>
          <PercentageInsanityFix>
            <TableHeader
              headerRef={headerRef}
              columns={columns}
              columnToKey={columnToKey}
              onResize={resizeCell}
              onColumnReorder={onColumnReorder}
              HeadingComponent={HeadingComponent}
              NewColumnButtonComponent={NewColumnButtonComponent}
            />
            <AutoSizeTamer role='rowgroup'>
              <AutoSizer renderProp={renderList} />
            </AutoSizeTamer>
            {FooterComponent && (
              <FooterWrapper role='rowgroup'>
                <FooterComponent columns={columns} />
              </FooterWrapper>
            )}
            <ActiveCellIndicator
              sizeStr={templateColumns}
              scrollerRef={scrollerRef}
              setOnScroll={setOnScroll}
            />
          </PercentageInsanityFix>
        </RelativeScrollArea>
        {busy && (
          <div role='row'>
            <LoadingCell role='gridcell' aria-colspan={columns.length + 2}>
              <span role='status'>
                <Spinner size='20px' />
                Loading
              </span>
            </LoadingCell>
          </div>
        )}
      </Table>
      {selectionMenuPoint &&
        menuCells &&
        renderCellSelectionMenu?.({
          cells: menuCells,
          point: selectionMenuPoint,
          onClose: closeSelectionMenu,
        })}
    </DndWrapper>
  );
}

interface TableProps {
  gridTemplateColumns: string;
  columnSizes: number[];
  contentRowWidth: string;
  rowHeight: number;
  totalContentHeight: number;
}

const Table = styled.div.attrs<TableProps>(p => ({
  style: {
    '--table-template-columns': p.gridTemplateColumns,
    '--table-content-width': p.contentRowWidth,
    ...p.columnSizes.reduce(
      (acc, size, i) => ({
        ...acc,
        [`--cell-width-${i + 1}`]: `${size}px`,
      }),
      {},
    ),
  } as Record<string, string>,
}))`
  /* Replaced with the real space below the grid by useAvailableHeight, before
   * the first paint. Only a fallback for the measurement never running. */
  --table-height: 80vh;
  --table-row-height: ${p => p.rowHeight}px;
  --table-inner-padding: 0.5rem;
  --table-select-width: 1.75rem;
  --table-menu-width: 0rem;
  --table-index-width: calc(
    var(--table-select-width) + 2.5rem + var(--table-menu-width) + 2.5rem
  );

  /* Touch needs a dedicated button for the right-click menu. */
  @media (hover: none), (pointer: coarse) {
    --table-select-width: 2.5rem;
    --table-menu-width: 2.5rem;
  }
  --table-content-height: ${p => p.totalContentHeight}px;
  background: ${p => tableTheme(p.theme).colors.bg};
  border-radius: ${p => tableTheme(p.theme).radius};
  overflow: hidden;
  overflow-x: auto;
  border: 1px solid ${p => tableTheme(p.theme).colors.bg2};
  width: 100%;
  position: relative;
  contain: paint;
  overscroll-behavior: contain;

  &:focus-visible {
    outline: none;
    box-shadow: 0 0 0 2px ${p => tableTheme(p.theme).colors.main};
  }
`;

const LoadingCell = styled.div`
  padding: ${p => tableTheme(p.theme).size()};

  > span {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: ${p => tableTheme(p.theme).size()};
  }
`;

const PercentageInsanityFix = styled.div`
  width: fit-content;
  min-width: 100%;
`;

const StyledList = styled(List<VirtualRowData>)`
  overflow-x: hidden !important;
  overflow-y: auto !important;
`;

/** Under the rows, above the horizontal scrollbar, always in view. */
const FooterWrapper = styled.div`
  position: relative;
  z-index: 9;
  background-color: ${p => tableTheme(p.theme).colors.bgBody};
  border-top: 1px solid ${p => tableTheme(p.theme).colors.bg2};
`;

const AutoSizeTamer = styled.div`
  height: min(var(--table-height), var(--table-content-height));
  width: 100%;
`;

const RelativeScrollArea = styled(ScrollArea)`
  & ${ScrollViewPort} {
    position: relative;
  }
`;
