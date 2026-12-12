import { CursorMode, TableEditorContext } from '../TableEditorContext.js';

export enum KeyboardInteraction {
  ExitEditMode,
  EditNextRow,
  InsertRowBelow,
  EditNextCell,
  EditPreviousCell,
  ExpandRow,
  Copy,
  DeleteCell,
  DeleteRow,
  MoveCursorUp,
  MoveCursorDown,
  MoveCursorLeft,
  MoveCursorRight,
  EnterEditModeWithEnter,
  EnterEditModeByTyping,
  MoveMultiSelectCornerUp,
  MoveMultiSelectCornerDown,
  MoveMultiSelectCornerLeft,
  MoveMultiSelectCornerRight,
  Undo,
}

export type TableCommands = {
  copy?: () => void;
  undo?: () => void;
  expand?: (row: number) => void;
  /**
   * Create a new row below the given row index. Returns true when the row is
   * inserted at that position (the caller moves the cursor one row down), or
   * false when it was appended at the bottom instead (e.g. under a column
   * sort, where a mid-table position has no meaning).
   */
  insertRowBelow?: (row: number) => boolean;
};

export type HandlerContext = {
  tableContext: TableEditorContext;
  event: React.KeyboardEvent | KeyboardEvent;
  tableRef: React.RefObject<HTMLDivElement | null>;
  translateCursor: (row: number, column: number) => void;
  columnCount: number;
  rowCount: number;
} & TableCommands;

export interface KeyboardHandler {
  id: KeyboardInteraction;
  /** Empty for handlers whose condition matches a range of keys. */
  keys: Set<string>;
  cursorMode: Set<CursorMode>;
  preventDefault?: boolean;
  disabledInReadOnly?: boolean;
  shift?: boolean;
  /**
   * When true, Ctrl/Cmd must be held. When false or omitted, the handler
   * only matches *without* Ctrl/Cmd. Omitted used to mean "either", which
   * made ArrowUp swallow Cmd/Ctrl+ArrowUp (go to parent).
   */
  mod?: boolean;
  condition?: (context: HandlerContext) => boolean;

  handler: (context: HandlerContext) => void;
}

/** True when the handler's `mod` flag matches the event's Ctrl/Cmd state. */
export function handlerMatchesModifier(
  handler: Pick<KeyboardHandler, 'mod'>,
  event: { metaKey: boolean; ctrlKey: boolean },
  isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform),
): boolean {
  if (!handler.mod) return !event.metaKey && !event.ctrlKey;

  return isMac ? event.metaKey : event.ctrlKey;
}

/** Nested controls and portaled dialogs own their own shortcuts and paste. */
export function isGridTarget(grid: HTMLElement, target: EventTarget) {
  return (
    target === grid ||
    (target instanceof Element &&
      target.matches('[role="gridcell"], [role="rowheader"]') &&
      target.closest('[role="grid"]') === grid)
  );
}

function arrowHandlers(
  key: string,
  rowStep: number,
  columnStep: number,
  move: KeyboardInteraction,
  extend: KeyboardInteraction,
): KeyboardHandler[] {
  const common = {
    keys: new Set([key]),
    cursorMode: new Set([CursorMode.Visual, CursorMode.MultiSelect]),
    preventDefault: true,
  };

  return [
    {
      ...common,
      id: move,
      shift: false,
      handler: ({ tableContext, translateCursor }) => {
        const {
          selectedRow,
          selectedColumn,
          multiSelectCornerRow,
          multiSelectCornerColumn,
          cursorMode,
        } = tableContext;

        if (cursorMode === CursorMode.MultiSelect) {
          tableContext.setMultiSelectCorner(undefined, undefined);
          tableContext.setCursorMode(CursorMode.Visual);
          translateCursor(
            rowStep + (multiSelectCornerRow! - selectedRow!),
            columnStep + (multiSelectCornerColumn! - selectedColumn!),
          );
        } else {
          translateCursor(rowStep, columnStep);
        }
      },
    },
    {
      ...common,
      id: extend,
      shift: true,
      condition: ({ tableContext }) =>
        tableContext.selectedRow !== undefined &&
        tableContext.selectedColumn !== undefined,
      handler: ({ tableContext, rowCount, columnCount }) => {
        const {
          selectedRow,
          selectedColumn,
          multiSelectCornerRow,
          multiSelectCornerColumn,
          cursorMode,
        } = tableContext;
        const extending = cursorMode === CursorMode.MultiSelect;
        const row = extending ? multiSelectCornerRow! : selectedRow!;
        const column = extending ? multiSelectCornerColumn! : selectedColumn!;
        const nextRow = Math.min(Math.max(0, row + rowStep), rowCount - 1);
        const nextColumn = Math.min(
          Math.max(0, column + columnStep),
          columnCount,
        );

        tableContext.setMultiSelectCorner(nextRow, nextColumn);
        tableContext.setCursorMode(CursorMode.MultiSelect);
        tableContext.listRef.current?.scrollToRow({
          index: nextRow,
          align: 'auto',
        });
      },
    },
  ];
}

const editNextRow: KeyboardHandler = {
  id: KeyboardInteraction.EditNextRow,
  keys: new Set(['Enter']),
  shift: false,
  cursorMode: new Set([CursorMode.Edit]),
  disabledInReadOnly: true,
  preventDefault: true,
  handler: ({ translateCursor }) => {
    translateCursor(1, 0);
  },
};

const insertRowBelow: KeyboardHandler = {
  id: KeyboardInteraction.InsertRowBelow,
  keys: new Set(['Enter']),
  shift: true,
  cursorMode: new Set([CursorMode.Visual, CursorMode.Edit]),
  disabledInReadOnly: true,
  preventDefault: true,
  condition: ({ insertRowBelow: command, tableContext }) =>
    command !== undefined && tableContext.selectedRow !== undefined,
  handler: context => {
    const { tableContext, translateCursor, rowCount } = context;
    const row = tableContext.selectedRow!;
    const positional = context.insertRowBelow!(row);

    tableContext.setCursorMode(CursorMode.Visual);

    if (positional) {
      // The new row materializes at row + 1; the cursor is already there
      // when it lands.
      translateCursor(1, 0);
    } else {
      // Appended: jump to the trailing empty row.
      translateCursor(rowCount - 1 - row, 0);
    }
  },
};

function tabHandler(direction: 1 | -1): KeyboardHandler {
  const backwards = direction === -1;

  return {
    id: backwards
      ? KeyboardInteraction.EditPreviousCell
      : KeyboardInteraction.EditNextCell,
    keys: new Set(['Tab']),
    shift: backwards,
    cursorMode: new Set([CursorMode.Edit]),
    disabledInReadOnly: true,
    preventDefault: true,
    handler: ({ tableContext, translateCursor, columnCount, rowCount }) => {
      const column = tableContext.selectedColumn!;
      const row = tableContext.selectedRow!;
      const atEdge = column === (backwards ? 1 : columnCount);

      if (!atEdge) {
        translateCursor(0, direction);
      } else if (row === (backwards ? 0 : rowCount - 1)) {
        // Commit the boundary cell and return to navigation.
        tableContext.exitEditMode();
      } else {
        // Wrap past the row header, which isn't an editable cell.
        translateCursor(direction, (backwards ? columnCount : 1) - column);
      }
    },
  };
}

const copyCommand: KeyboardHandler = {
  id: KeyboardInteraction.Copy,
  keys: new Set(['c']),
  mod: true,
  cursorMode: new Set([CursorMode.Visual, CursorMode.MultiSelect]),
  condition: ({ tableContext }) =>
    tableContext.selectedColumn !== undefined &&
    tableContext.selectedRow !== undefined,

  handler: ({ event, copy }) => {
    event.preventDefault();
    copy?.();
  },
};

const undoCommand: KeyboardHandler = {
  id: KeyboardInteraction.Undo,
  keys: new Set(['z']),
  mod: true,
  cursorMode: new Set([CursorMode.Visual, CursorMode.MultiSelect]),
  disabledInReadOnly: true,
  condition: () => document.activeElement?.tagName !== 'INPUT',
  handler: ({ undo }) => {
    undo?.();
  },
};

const deleteCell: KeyboardHandler = {
  id: KeyboardInteraction.DeleteCell,
  keys: new Set(['Delete', 'Backspace']),
  cursorMode: new Set([CursorMode.Visual, CursorMode.MultiSelect]),
  disabledInReadOnly: true,
  condition: ({ tableContext }) =>
    tableContext.selectedColumn !== 0 &&
    tableContext.selectedColumn !== undefined &&
    tableContext.selectedRow !== undefined,

  handler: ({ tableContext }) => {
    tableContext.clearCell();
  },
};

const deleteRow: KeyboardHandler = {
  id: KeyboardInteraction.DeleteRow,
  keys: new Set(['Delete', 'Backspace']),
  cursorMode: new Set([CursorMode.Visual]),
  disabledInReadOnly: true,
  condition: ({ tableContext }) =>
    tableContext.selectedColumn === 0 &&
    tableContext.selectedColumn !== undefined &&
    tableContext.selectedRow !== undefined,

  handler: ({ tableContext }) => {
    tableContext.clearRow(tableContext.selectedRow!);
  },
};

const enterEditModeWithEnter: KeyboardHandler = {
  id: KeyboardInteraction.EnterEditModeWithEnter,
  keys: new Set(['Enter']),
  shift: false,
  cursorMode: new Set([CursorMode.Visual]),
  disabledInReadOnly: true,
  condition: ({ tableContext }) =>
    tableContext.selectedColumn !== undefined &&
    tableContext.selectedColumn !== 0 &&
    tableContext.selectedRow !== undefined,

  handler: ({ tableContext }) => {
    tableContext.setCursorMode(CursorMode.Edit);
  },
};

const expandRow: KeyboardHandler = {
  id: KeyboardInteraction.ExpandRow,
  cursorMode: new Set([CursorMode.Visual]),
  keys: new Set(['Enter']),
  shift: false,
  condition: ({ tableContext }) => tableContext.selectedColumn === 0,
  handler: ({ expand, tableContext }) => {
    expand?.(tableContext.selectedRow!);
  },
};

const enterEditModeByTyping: KeyboardHandler = {
  id: KeyboardInteraction.EnterEditModeByTyping,
  keys: new Set(),
  cursorMode: new Set([CursorMode.Visual]),
  disabledInReadOnly: true,
  condition: ({ tableContext, event }) =>
    /^\S$/u.test(event.key) &&
    tableContext.selectedColumn !== undefined &&
    tableContext.selectedColumn !== 0 &&
    tableContext.selectedRow !== undefined,

  preventDefault: true,
  handler: ({ tableContext, event }) => {
    tableContext.enterEditModeWithCharacter(event.key);
    tableContext.setCursorMode(CursorMode.Edit);
  },
};

export const tableKeyboardHandlers = [
  editNextRow,
  insertRowBelow,
  tabHandler(1),
  tabHandler(-1),
  expandRow,
  copyCommand,
  undoCommand,
  deleteCell,
  deleteRow,
  enterEditModeWithEnter,
  enterEditModeByTyping,
  ...arrowHandlers(
    'ArrowUp',
    -1,
    0,
    KeyboardInteraction.MoveCursorUp,
    KeyboardInteraction.MoveMultiSelectCornerUp,
  ),
  ...arrowHandlers(
    'ArrowDown',
    1,
    0,
    KeyboardInteraction.MoveCursorDown,
    KeyboardInteraction.MoveMultiSelectCornerDown,
  ),
  ...arrowHandlers(
    'ArrowLeft',
    0,
    -1,
    KeyboardInteraction.MoveCursorLeft,
    KeyboardInteraction.MoveMultiSelectCornerLeft,
  ),
  ...arrowHandlers(
    'ArrowRight',
    0,
    1,
    KeyboardInteraction.MoveCursorRight,
    KeyboardInteraction.MoveMultiSelectCornerRight,
  ),
];
