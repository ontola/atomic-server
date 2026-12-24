import { useEffect, useEffectEvent, type RefObject } from 'react';
import { isGridTarget } from '../helpers/keyboardHandlers.js';

/** `beforeinput` is what a key the grid leaves alone (Delete, space) does. */
const CLAIMED = ['copy', 'cut', 'paste', 'beforeinput'];

/**
 * Claims the clipboard and input events of a grid that is embedded in a rich
 * text editor, while one of its cells has focus. The browser aims those events
 * at the editor's text selection, which stays outside the grid, so the editor
 * would paste over the embed or delete it, and the grid would hear nothing.
 * Caught on the document, before they reach the editor.
 */
export function useEmbeddedInput(
  tableRef: RefObject<HTMLDivElement | null>,
  onPaste: (data: DataTransfer | null) => void,
  onCopy: () => void,
) {
  const claim = useEffectEvent((event: Event) => {
    const grid = tableRef.current;
    const editor = grid?.closest('[contenteditable="true"]');
    const focused = grid?.ownerDocument.activeElement;

    if (
      !grid ||
      !focused ||
      !isGridTarget(grid, focused) ||
      !editor?.contains(event.target as Node)
    ) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    if (event.type === 'paste')
      onPaste((event as ClipboardEvent).clipboardData);
    if (event.type === 'copy') onCopy();
  });

  useEffect(() => {
    const doc = tableRef.current?.ownerDocument;
    const listener = (event: Event) => claim(event);

    CLAIMED.forEach(type => doc?.addEventListener(type, listener, true));

    return () =>
      CLAIMED.forEach(type => doc?.removeEventListener(type, listener, true));
  }, [tableRef]);
}
