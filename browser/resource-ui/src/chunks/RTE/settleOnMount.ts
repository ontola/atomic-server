import type { Editor } from '@tiptap/core';

/**
 * Lets plugins finish the document before TipTap's `autofocus` runs; pass it as
 * `onMount`. The first transaction makes TrailingNode add an empty paragraph
 * after a list, table or code block. In Safari and WebKitGTK the `focus`
 * command focuses the DOM while its own transaction is still open, and that
 * focus dispatches the first transaction. The command then throws "Applying a
 * mismatched transaction" and the editor never becomes `isInitialized`.
 */
export const settleOnMount = ({ editor }: { editor: Editor }): void => {
  editor.view.dispatch(editor.state.tr.setMeta('addToHistory', false));
};
