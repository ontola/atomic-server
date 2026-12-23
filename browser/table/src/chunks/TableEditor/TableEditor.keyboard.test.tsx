// @vitest-environment jsdom
// @wc-ignore-file
import { useMemo, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider, type DefaultTheme } from 'styled-components';
import { FancyTable } from './TableEditor.js';
import { Cell } from './Cell.js';
import { CursorMode, useTableEditorContext } from './TableEditorContext.js';
import { KeyboardInteraction } from './helpers/keyboardHandlers.js';
import { useCellOptions } from './hooks/useCellOptions.js';

vi.mock('./DndWrapper.js', () => ({
  DndWrapper: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('./TableHeader.js', () => ({ TableHeader: () => <div role='row' /> }));
// jsdom has no layout, so the grid's height probe would hand react-window a
// zero-height viewport and no row would render.
vi.mock('react-virtualized-auto-sizer', () => ({
  AutoSizer: ({
    renderProp,
  }: {
    renderProp: (props: { height: number }) => React.ReactNode;
  }) => renderProp({ height: 400 }),
}));

const theme = {
  colors: { main: '#4C6FA5', bg: '#fff', bg1: '#eee', textLight: '#777' },
  animation: { duration: '0s' },
  size: () => '8px',
} as unknown as DefaultTheme;

const ROW_COUNT = 3;

/**
 * Mirrors how a real editor cell works (see TablePage/TableCell.tsx): the
 * display value is swapped for an editor while this cell is the active one
 * and the grid is in Edit mode.
 */
interface TestCellProps {
  rowIndex: number;
  columnIndex: number;
  portal?: boolean;
  /** Renders its own popover/dialog-like surface that owns the Escape key. */
  ownsEscape?: boolean;
  /** Drops focus when its surface closes, like a dialog restoring focus to a
   * trigger that has already unmounted. */
  dropsFocusOnClose?: boolean;
}

function TestCell({
  rowIndex,
  columnIndex,
  portal,
  ownsEscape,
  dropsFocusOnClose,
}: TestCellProps): JSX.Element {
  const { cursorMode, selectedRow, selectedColumn } = useTableEditorContext();
  const isEditing =
    cursorMode === CursorMode.Edit &&
    selectedRow === rowIndex &&
    selectedColumn === columnIndex;

  return (
    <Cell rowIndex={rowIndex} columnIndex={columnIndex}>
      {isEditing &&
        portal &&
        createPortal(<button>Pick a day</button>, document.body)}
      {isEditing ? (
        ownsEscape ? (
          <SurfaceEditor
            rowIndex={rowIndex}
            dropsFocusOnClose={!!dropsFocusOnClose}
          />
        ) : (
          <input aria-label={`edit row ${rowIndex}`} autoFocus />
        )
      ) : (
        `row ${rowIndex}`
      )}
    </Cell>
  );
}

/**
 * Stand-in for the popover- and dialog-backed editors (AtomicURLCell,
 * MarkdownCell, JSONCell). While its surface is open it takes ownership of
 * Escape, and closing that surface is all it does with the key — it never
 * tells the grid to leave Edit mode. That is exactly the contract the real
 * editors have with the table, so the grid itself has to notice.
 */
function SurfaceEditor({
  rowIndex,
  dropsFocusOnClose,
}: {
  rowIndex: number;
  dropsFocusOnClose: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(true);

  const options = useMemo(
    () =>
      open
        ? {
            disabledKeyboardInteractions: new Set([
              KeyboardInteraction.ExitEditMode,
            ]),
          }
        : {},
    [open],
  );

  useCellOptions(options);

  if (!open) {
    return <span>surface closed</span>;
  }

  return (
    <input
      aria-label={`surface row ${rowIndex}`}
      autoFocus
      onKeyDown={e => {
        if (e.key !== 'Escape') {
          return;
        }

        e.preventDefault();
        setOpen(false);

        if (dropsFocusOnClose) {
          (e.target as HTMLElement).blur();
        }
      }}
    />
  );
}

function DraftEditor({ onCommit }: { onCommit: (value: string) => void }) {
  const [value, setValue] = useState('stored');

  return (
    <input
      aria-label='row draft'
      autoFocus
      value={value}
      onChange={event => setValue(event.target.value)}
      onKeyDown={event => {
        if (event.key === 'Enter') onCommit(value);
      }}
    />
  );
}

function DraftCell({
  index,
  onCommit,
}: {
  index: number;
  onCommit: (value: string) => void;
}) {
  const { cursorMode, selectedRow, selectedColumn } = useTableEditorContext();
  const editing =
    cursorMode === CursorMode.Edit &&
    selectedRow === index &&
    selectedColumn === 1;

  return (
    <Cell rowIndex={index} columnIndex={1}>
      {editing ? <DraftEditor onCommit={onCommit} /> : 'stored'}
    </Cell>
  );
}

const EmptyHeading = () => <></>;
const NoNewColumn = () => null;

function draftGrid(
  itemCount: number,
  itemKey: (index: number) => string,
  children: (props: { index: number }) => JSX.Element,
) {
  return (
    <ThemeProvider theme={theme}>
      <FancyTable
        columns={['name']}
        itemCount={itemCount}
        itemKey={itemKey}
        columnToKey={String}
        labelledBy='table-title'
        HeadingComponent={EmptyHeading}
        NewColumnButtonComponent={NoNewColumn}
      >
        {children}
      </FancyTable>
    </ThemeProvider>
  );
}

function renderGrid(
  cellProps: Omit<TestCellProps, 'rowIndex' | 'columnIndex'> = {},
  columns = ['name'],
  container?: HTMLElement,
) {
  const onSelectedCellChange = vi.fn();
  const onClearCells = vi.fn();
  const onPasteCommand = vi.fn();

  render(
    <ThemeProvider theme={theme}>
      <FancyTable
        columns={columns}
        itemCount={ROW_COUNT}
        onClearCells={onClearCells}
        onPasteCommand={onPasteCommand}
        columnToKey={String}
        labelledBy='table-title'
        onSelectedCellChange={onSelectedCellChange}
        HeadingComponent={() => <></>}
        NewColumnButtonComponent={() => null}
      >
        {({ index }) => (
          <>
            {columns.map((column, i) => (
              <TestCell
                key={column}
                rowIndex={index}
                columnIndex={i + 1}
                {...cellProps}
              />
            ))}
          </>
        )}
      </FancyTable>
    </ThemeProvider>,
    { container },
  );

  return { onSelectedCellChange, onClearCells, onPasteCommand };
}

function getCell(row: number, column = 1): HTMLElement {
  const cell = document.querySelector(
    `[aria-rowindex="${row + 2}"] > [aria-colindex="${column + 1}"]`,
  );

  if (!cell) {
    throw new Error(`No cell rendered for row ${row}`);
  }

  return cell as HTMLElement;
}

/** The row/column the grid reports as active, via `onSelectedCellChange`. */
function selectedCell(onSelectedCellChange: ReturnType<typeof vi.fn>) {
  const calls = onSelectedCellChange.mock.calls;

  return calls[calls.length - 1];
}

beforeAll(() => {
  class ResizeObserverStub {
    public observe() {}
    public unobserve() {}
    public disconnect() {}
  }

  globalThis.ResizeObserver =
    ResizeObserverStub as unknown as typeof ResizeObserver;

  // The first render in this file costs an order of magnitude more than the
  // ones after it, measured at rest: 251 ms against 17 to 20 ms. It is where
  // styled-components builds its stylesheet and jsdom parses it, and where the
  // grid's own modules run for the first time. That one-time cost used to land
  // on whichever test happened to run first, which under CI load put that test
  // over vitest's 5 s default. Paying it here, where the hook's own timeout
  // covers it, leaves each test measuring only its own work.
  renderGrid();
  cleanup();
});

afterEach(cleanup);

function selectCell(row: number, column = 1) {
  const cell = getCell(row, column);
  fireEvent.mouseDown(cell);
  fireEvent.mouseUp(cell);
  fireEvent.click(cell);
}

describe('grid navigation and selection', () => {
  it('tabs through data cells in both directions and finishes at either end', () => {
    const { onSelectedCellChange } = renderGrid({}, ['name', 'date']);

    selectCell(1);
    fireEvent.keyDown(getCell(1), { key: 'Enter' });

    const tab = (shiftKey = false) =>
      fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey });

    tab(true);
    expect(selectedCell(onSelectedCellChange)).toEqual([0, 2]);
    tab();
    expect(selectedCell(onSelectedCellChange)).toEqual([1, 1]);
    tab();
    expect(selectedCell(onSelectedCellChange)).toEqual([1, 2]);
    tab();
    tab();
    tab();
    expect(selectedCell(onSelectedCellChange)).toEqual([2, 2]);
    expect(screen.queryByRole('textbox')).toBeNull();

    selectCell(0);
    fireEvent.keyDown(getCell(0), { key: 'Enter' });
    tab(true);
    expect(selectedCell(onSelectedCellChange)).toEqual([0, 1]);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('keeps arrows on the same row and never extends a range past the last row', () => {
    const { onClearCells, onSelectedCellChange } = renderGrid();
    selectCell(1);
    fireEvent.keyDown(getCell(1), { key: 'ArrowRight' });
    expect(selectedCell(onSelectedCellChange)).toEqual([1, 1]);
    fireEvent.keyDown(getCell(1), { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(getCell(1), { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(getCell(1), { key: 'Delete' });
    expect(onClearCells).toHaveBeenCalledExactlyOnceWith([
      [1, 'name'],
      [2, 'name'],
    ]);

    fireEvent.keyDown(getCell(1), { key: 'Escape' });
    fireEvent.keyDown(getCell(1), { key: 'Enter' });
    expect(screen.getByLabelText('edit row 1')).toBe(document.activeElement);
  });

  it('starts typing with Unicode characters and leaves composition and handled keys alone', () => {
    renderGrid();
    selectCell(0);
    fireEvent.keyDown(getCell(0), { key: 'x', isComposing: true });
    fireEvent.keyDown(getCell(0), { key: 'ArrowDown', altKey: true });
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.keyDown(getCell(0), { key: 'é' });
    const input = screen.getByLabelText('edit row 0');
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    input.addEventListener('keydown', e => e.preventDefault(), { once: true });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
  });

  it('leaves Escape, navigation and paste inside a portaled editor to the popup', () => {
    const { onPasteCommand } = renderGrid({ portal: true });
    const clipboardData = {
      getData: () => '<table><tr><td>June</td></tr></table>',
    };

    selectCell(0);
    fireEvent.keyDown(getCell(0), { key: 'Enter' });
    const popup = screen.getByRole('button', { name: 'Pick a day' });
    popup.focus();
    fireEvent.paste(popup, { clipboardData });
    expect(onPasteCommand).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(popup, { key: 'Tab' })).toBe(true);
    expect(fireEvent.keyDown(popup, { key: 'Escape' })).toBe(true);
    expect(document.activeElement).toBe(popup);

    fireEvent.keyDown(screen.getByLabelText('edit row 0'), { key: 'Escape' });
    fireEvent.paste(document.body, { clipboardData });
    expect(onPasteCommand).not.toHaveBeenCalled();
    fireEvent.paste(getCell(0), { clipboardData });
    expect(onPasteCommand).toHaveBeenCalledExactlyOnceWith([
      { index: [0, 'name'], data: 'June' },
    ]);
  });
});

describe('embedded in a rich text editor', () => {
  // The browser targets the editor's own selection, not the focused cell.
  function embed() {
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.innerHTML = '<p>Intro</p>';
    const text = editor.querySelector('p')!;
    const container = document.createElement('div');
    container.setAttribute('contenteditable', 'false');
    editor.append(container);
    document.body.append(editor);
    const editorEvent = vi.fn();

    for (const type of ['copy', 'cut', 'paste', 'beforeinput']) {
      editor.addEventListener(type, editorEvent);
    }

    return {
      text,
      editor,
      editorEvent,
      ...renderGrid({}, ['name'], container),
    };
  }

  const clipboardData = {
    getData: () => '<table><tr><td>June</td></tr></table>',
  };

  it('keeps clipboard and input of a focused cell from the editor (#2097)', () => {
    const { text, editor, editorEvent, onPasteCommand } = embed();
    selectCell(0);

    // `false`: the default is prevented, or the browser edits the document.
    expect(fireEvent.paste(text, { clipboardData })).toBe(false);
    expect(fireEvent.paste(getCell(0), { clipboardData })).toBe(false);
    expect(onPasteCommand).toHaveBeenCalledTimes(2);
    expect(onPasteCommand).toHaveBeenCalledWith([
      { index: [0, 'name'], data: 'June' },
    ]);
    expect(fireEvent.cut(text)).toBe(false);
    expect(fireEvent.copy(text)).toBe(false);
    // What the browser does for a Delete the grid handled itself.
    expect(
      fireEvent(
        text,
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: 'deleteContentForward',
        }),
      ),
    ).toBe(false);
    expect(editorEvent).not.toHaveBeenCalled();
    editor.remove();
  });

  it('leaves the editor its own clipboard events', () => {
    const { text, editor, editorEvent, onPasteCommand } = embed();
    selectCell(0);
    editor.tabIndex = 0;
    editor.focus();

    expect(fireEvent.paste(text, { clipboardData })).toBe(true);
    expect(onPasteCommand).not.toHaveBeenCalled();
    expect(editorEvent).toHaveBeenCalledTimes(1);
    editor.remove();
  });
});

describe('keyboard navigation after leaving edit mode', () => {
  it('moves the cursor after Escape from a plain cell editor', () => {
    const { onSelectedCellChange } = renderGrid();

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    expect(selectedCell(onSelectedCellChange)).toEqual([0, 1]);

    fireEvent.keyDown(getCell(0), { key: 'Enter' });
    const input = screen.getByLabelText('edit row 0');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('edit row 0')).toBeNull();

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(selectedCell(onSelectedCellChange)).toEqual([1, 1]);
  });

  it('moves the cursor after a single Escape from an editor that owns the key', () => {
    const { onSelectedCellChange } = renderGrid({ ownsEscape: true });

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    fireEvent.keyDown(getCell(0), { key: 'Enter' });

    const input = screen.getByLabelText('surface row 0');
    fireEvent.keyDown(input, { key: 'Escape' });

    // One Escape, and the grid is navigable again — no second one needed.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(selectedCell(onSelectedCellChange)).toEqual([1, 1]);
  });

  it('hands focus back to the grid when the editor closes', () => {
    renderGrid({ ownsEscape: true, dropsFocusOnClose: true });

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    fireEvent.keyDown(getCell(0), { key: 'Enter' });

    fireEvent.keyDown(screen.getByLabelText('surface row 0'), {
      key: 'Escape',
    });

    expect(screen.getByRole('grid').contains(document.activeElement)).toBe(
      true,
    );
  });

  it('keeps its rows mounted while the cursor moves', () => {
    renderGrid();

    const before = getCell(1);

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    fireEvent.keyDown(getCell(0), { key: 'ArrowDown' });

    // react-window is handed a `Row` component; if its identity changes per
    // render every row unmounts and remounts, which resets the list's scroll
    // position and re-runs each cell's mount effects.
    expect(getCell(1)).toBe(before);
  });

  it('keeps the active draft and focus through fresh row callbacks and added rows', () => {
    const commit = vi.fn();
    const updatedCommit = vi.fn();
    const key = (index: number) => `row-${index}`;
    const row = ({ index }: { index: number }) => (
      <DraftCell index={index} onCommit={commit} />
    );
    const { rerender } = render(draftGrid(ROW_COUNT, key, row));

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    fireEvent.keyDown(getCell(0), { key: 'Enter' });
    const input = screen.getByLabelText('row draft');
    fireEvent.change(input, { target: { value: 'Hello' } });

    // A collection refresh supplies a new renderer even for the same row.
    // Its data must update without replacing the input midway through a fill.
    const refreshedRow = ({ index }: { index: number }) =>
      index === 1 ? (
        <Cell rowIndex={index} columnIndex={1}>
          refreshed collection row
        </Cell>
      ) : (
        <DraftCell index={index} onCommit={updatedCommit} />
      );
    rerender(draftGrid(ROW_COUNT, index => key(index), refreshedRow));
    expect(screen.getByLabelText('row draft')).toBe(input);
    expect((input as HTMLInputElement).value).toBe('Hello');
    expect(document.activeElement).toBe(input);
    expect(getCell(1).textContent).toBe('refreshed collection row');

    // Appending a trailing entry row must not discard an existing draft either.
    rerender(draftGrid(ROW_COUNT + 1, key, props => refreshedRow(props)));
    expect(screen.getByLabelText('row draft')).toBe(input);
    expect((input as HTMLInputElement).value).toBe('Hello');
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(updatedCommit).toHaveBeenCalledExactlyOnceWith('Hello');
    expect(commit).not.toHaveBeenCalled();
  });

  it('resets the draft when the logical row at the same index changes', () => {
    const commit = vi.fn();
    const row = ({ index }: { index: number }) => (
      <DraftCell index={index} onCommit={commit} />
    );
    const { rerender } = render(
      draftGrid(ROW_COUNT, index => `old-${index}`, row),
    );

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));
    fireEvent.keyDown(getCell(0), { key: 'Enter' });
    const input = screen.getByLabelText('row draft');
    fireEvent.change(input, { target: { value: 'old row draft' } });

    rerender(draftGrid(ROW_COUNT, index => `replacement-${index}`, row));
    const replacement = screen.getByLabelText('row draft');
    expect(replacement).not.toBe(input);
    expect((replacement as HTMLInputElement).value).toBe('stored');
    expect(commit).not.toHaveBeenCalled();
  });

  it('still routes arrow keys when focus was lost entirely', () => {
    const { onSelectedCellChange } = renderGrid();

    fireEvent.mouseDown(getCell(0));
    fireEvent.click(getCell(0));

    // Something outside the grid took focus and then went away — a dialog
    // restoring focus to a button that has since unmounted, say. The grid
    // still owns a selected cell, so it should still answer the arrow keys.
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    fireEvent.keyDown(document.body, { key: 'ArrowDown' });

    expect(selectedCell(onSelectedCellChange)).toEqual([1, 1]);
    expect(screen.getByRole('grid').contains(document.activeElement)).toBe(
      true,
    );
  });
});
