/**
 * Scrolls the row being edited back into view after the list changed height.
 *
 * On a phone, focusing a cell editor opens the on-screen keyboard and the grid
 * shrinks to the space left above it (`useAvailableHeight`). The list keeps its
 * scroll offset, so a row near the bottom of a tall table falls out of the
 * rendered range and unmounts; the editor goes with it, focus is lost and the
 * keyboard closes. The grid then grows back, the row remounts and refocuses,
 * and the keyboard opens again: a loop in which the row can't be filled in.
 *
 * Runs from react-window's `onResize`, a layout effect that comes before the
 * one recomputing the rendered range from `scrollTop`, so the row is never
 * unmounted. That is also why this sets `scrollTop` itself: the list's
 * `scrollToRow` still measures with the old height at that point and finds
 * the row visible.
 */
export function keepActiveRowInView(
  element: Pick<HTMLElement, 'scrollTop'> | null | undefined,
  {
    editing,
    selectedRow,
    rowHeight,
    height,
    previousHeight,
  }: {
    editing: boolean;
    selectedRow: number | undefined;
    rowHeight: number;
    height: number;
    previousHeight: number;
  },
): void {
  if (!element || !editing || selectedRow === undefined) {
    return;
  }

  if (height === previousHeight || selectedRow < 0) {
    return;
  }

  const top = selectedRow * rowHeight;
  const bottom = top + rowHeight;

  if (top < element.scrollTop) {
    element.scrollTop = top;
  } else if (bottom > element.scrollTop + height) {
    element.scrollTop = bottom - height;
  }
}
