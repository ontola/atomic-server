import { Extension } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { canJoin } from '@tiptap/pm/transform';
import {
  Selection,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@tiptap/pm/state';

/**
 * Backspace in lists without splitting them.
 *
 * TipTap's list keymap lifts the item out of its list when Backspace is
 * pressed at the start of it. For an item in the middle of a list that splits
 * the list in two, with a paragraph in between. Removing an empty bullet that
 * way leaves an empty paragraph between two lists (a blank line), and the
 * next Backspace leaves two separate lists next to each other (a gap the
 * height of a list's bottom margin). Phones hit this all the time: Android
 * keyboards send Backspace for every deletion, and ProseMirror maps it to
 * this keymap.
 *
 * - An empty item between two other items is removed, and the cursor moves to
 *   the end of the item above it.
 * - At the start of a paragraph between two lists of the same type, the
 *   paragraph's text joins the last item above, and the two lists become one.
 *
 * Everything else (the first or last item, an item with text) keeps TipTap's
 * behaviour, so Backspace still turns a bullet into a paragraph.
 */

const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);
const ITEM_TYPES = new Set(['listItem', 'taskItem']);

const isList = (node: PMNode | null | undefined) =>
  !!node && LIST_TYPES.has(node.type.name);

/** Removes an empty list item that has items both above and below it. */
export function removeEmptyMiddleListItem(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  const { $from } = selection;

  if (!selection.empty || $from.depth < 3 || $from.parentOffset !== 0) {
    return false;
  }

  const textblock = $from.parent;
  const item = $from.node(-1);
  const list = $from.node(-2);
  const index = $from.index(-2);

  if (
    !textblock.isTextblock ||
    textblock.content.size !== 0 ||
    !ITEM_TYPES.has(item.type.name) ||
    item.childCount !== 1 ||
    !isList(list) ||
    index === 0 ||
    index === list.childCount - 1
  ) {
    return false;
  }

  if (dispatch) {
    const itemStart = $from.before(-1);
    const tr = state.tr.delete(itemStart, $from.after(-1));
    const target = Selection.near(tr.doc.resolve(itemStart), -1);
    dispatch(tr.setSelection(target).scrollIntoView());
  }

  return true;
}

/**
 * At the start of a paragraph between two lists of the same type: append its
 * text to the last item of the list above and join the two lists.
 */
export function joinParagraphBetweenLists(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  const { $from } = selection;

  if (!selection.empty || $from.depth < 1 || $from.parentOffset !== 0) {
    return false;
  }

  const paragraph = $from.parent;
  const container = $from.node(-1);
  const index = $from.index(-1);

  if (
    paragraph.type.name !== 'paragraph' ||
    ITEM_TYPES.has(container.type.name) ||
    index === 0 ||
    index === container.childCount - 1
  ) {
    return false;
  }

  const before = container.child(index - 1);
  const after = container.child(index + 1);

  if (!isList(before) || !isList(after) || before.type !== after.type) {
    return false;
  }

  const paragraphStart = $from.before();
  // The end of the last textblock in the list above, however deeply nested.
  const end = Selection.findFrom(state.doc.resolve(paragraphStart), -1, true);

  if (!end) {
    return false;
  }

  if (dispatch) {
    const target = end.from;
    const tr = state.tr.delete(paragraphStart, $from.after());

    if (canJoin(tr.doc, paragraphStart)) {
      tr.join(paragraphStart);
    }

    // `target` lies before everything that changed, so it needs no mapping.
    tr.insert(target, paragraph.content);
    dispatch(
      tr.setSelection(TextSelection.create(tr.doc, target)).scrollIntoView(),
    );
  }

  return true;
}

export const ListBackspace = Extension.create({
  name: 'listBackspace',
  // Before TipTap's ListKeymap, which would lift the item out of its list.
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const { view } = editor;
        const dispatch = (tr: Transaction) => view.dispatch(tr);

        return (
          removeEmptyMiddleListItem(view.state, dispatch) ||
          joinParagraphBetweenLists(view.state, dispatch)
        );
      },
    };
  },
});
