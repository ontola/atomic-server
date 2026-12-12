import { useCallback } from 'react';
import {
  HandlerContext,
  handlerMatchesModifier,
  isGridTarget,
  KeyboardHandler,
  TableCommands,
  tableKeyboardHandlers,
} from '../helpers/keyboardHandlers.js';
import { CursorMode, useTableEditorContext } from '../TableEditorContext.js';
import { useTableHost } from '../../../host.js';

const matchShift = (
  handler: KeyboardHandler,
  event: React.KeyboardEvent<HTMLDivElement> | KeyboardEvent,
) => handler.shift === undefined || handler.shift === event.shiftKey;

const matchCondition = (handler: KeyboardHandler, context: HandlerContext) =>
  handler.condition === undefined || handler.condition(context);

const tableHeaderHasFocus = (
  headerRef: React.RefObject<HTMLDivElement | null>,
) => headerRef.current?.contains(document.activeElement);

export function useTableEditorKeyboardNavigation(
  columnCount: number,
  rowCount: number,
  tableRef: React.RefObject<HTMLDivElement | null>,
  headerRef: React.RefObject<HTMLDivElement | null>,
  commands: TableCommands,
) {
  const tableContext = useTableEditorContext();
  const {
    readOnly,
    disabledKeyboardInteractions,
    selectedRow,
    selectedColumn,
    setActiveCell,
    listRef,
    emitInteractionsFired,
  } = tableContext;

  const { hasControlLock } = useTableHost();

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement> | KeyboardEvent) => {
      const native = 'nativeEvent' in e ? e.nativeEvent : e;

      if (
        hasControlLock ||
        rowCount === 0 ||
        e.defaultPrevented ||
        native.isComposing ||
        e.altKey ||
        tableHeaderHasFocus(headerRef)
      ) {
        return;
      }

      if ('nativeEvent' in e) {
        const grid = e.currentTarget;

        if (
          tableContext.cursorMode === CursorMode.Edit
            ? !grid.contains(e.target as Node)
            : !isGridTarget(grid, e.target)
        ) {
          return;
        }
      }

      const translateCursor = (r: number, c: number) => {
        // Enter may be targeting the next row before it has been added.
        // react-window throws if scrollToRow receives an out-of-range index.
        const row = Math.min(Math.max((selectedRow ?? 0) + r, 0), rowCount - 1);
        const column = Math.min(
          Math.max((selectedColumn ?? 0) + c, 0),
          columnCount,
        );

        listRef.current?.scrollToRow({ index: row, align: 'auto' });
        setActiveCell(row, column);
      };

      const context: HandlerContext = {
        tableContext,
        event: e,
        tableRef,
        columnCount,
        rowCount,
        ...commands,
        translateCursor,
      };

      const handlers = tableKeyboardHandlers.filter(
        h =>
          !disabledKeyboardInteractions.has(h.id) &&
          (h.keys.size === 0 || h.keys.has(e.key)) &&
          h.cursorMode.has(tableContext.cursorMode) &&
          (readOnly ? !h.disabledInReadOnly : true) &&
          matchShift(h, e) &&
          handlerMatchesModifier(h, e) &&
          matchCondition(h, context),
      );

      if (handlers.length === 0) return;

      // Native events only arrive through the lost-focus fallback.
      if (!('nativeEvent' in e)) {
        tableRef.current?.focus({ preventScroll: true });
      }

      for (const handler of handlers) {
        if (handler.preventDefault) {
          e.preventDefault();
        }

        handler.handler(context);
      }

      emitInteractionsFired(handlers.map(h => h.id));
    },
    [
      commands,
      listRef,
      setActiveCell,
      columnCount,
      rowCount,
      tableRef,
      headerRef,
      readOnly,
      disabledKeyboardInteractions,
      selectedRow,
      selectedColumn,
      tableContext,
      hasControlLock,
      emitInteractionsFired,
    ],
  );

  return handleKeyDown;
}
