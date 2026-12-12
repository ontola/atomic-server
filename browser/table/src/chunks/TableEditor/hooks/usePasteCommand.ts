import { useCallback } from 'react';
import { isGridTarget } from '../helpers/keyboardHandlers.js';
import { parseHTMLTable } from '../helpers/clipboard.js';
import { useTableEditorContext } from '../TableEditorContext.js';
import { CellPasteData } from '../types.js';

const matrixToCellPasteData = <T>(
  matrix: string[][],
  columns: T[],
  offsetRow: number,
  offsetCol: number,
): CellPasteData<T>[] => {
  const cellPasteData: CellPasteData<T>[] = [];

  for (const [rowIndex, row] of matrix.entries()) {
    for (const [colIndex, cell] of row.entries()) {
      cellPasteData.push({
        index: [
          rowIndex + offsetRow,
          columns[colIndex + Math.max(0, offsetCol - 1)],
        ],
        data: cell,
      });
    }
  }

  return cellPasteData;
};

export function usePasteCommand<T>(
  columns: T[],
  onPaste?: (pasteData: CellPasteData<T>[]) => void,
) {
  const { selectedRow, selectedColumn } = useTableEditorContext();

  const triggerPaste = useCallback(
    (event: React.ClipboardEvent<HTMLDivElement>) => {
      if (selectedColumn === undefined || selectedRow === undefined) {
        return;
      }

      if (
        event.defaultPrevented ||
        !isGridTarget(event.currentTarget, event.target)
      ) {
        return;
      }

      const htmlData = event.clipboardData?.getData('text/html');

      if (htmlData) {
        const parsedData = parseHTMLTable(htmlData);
        const cellPasteData = matrixToCellPasteData(
          parsedData,
          columns,
          selectedRow,
          selectedColumn,
        );

        onPaste?.(cellPasteData);
      }
    },
    [selectedRow, selectedColumn, columns, onPaste],
  );

  return triggerPaste;
}
