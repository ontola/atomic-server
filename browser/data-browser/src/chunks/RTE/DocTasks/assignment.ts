// @wc-ignore-file: attribute names, no UI text.
import type { Editor } from '@tiptap/react';
import type { Store } from '@tomic/react';
import { loroUndoPluginKey } from 'loro-prosemirror';
import {
  ITEM_ID_ATTR,
  ITEM_TASK_ATTR,
} from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import {
  DOC_TASK_SAVE,
  findDocTaskItem,
  followDocItem,
  newDocTask,
} from '../../../helpers/tasks/docTask';
import { UNDO_MERGE_MS } from '../documentUndoSession';

/**
 * Points the item with `value` (by `by`) at `task`, or at none with null. An
 * undo step of its own: Cmd/Ctrl+Z takes back just the assignment, and not the
 * words typed a moment before.
 */
function setItemTask(
  editor: Editor,
  value: string,
  by: typeof ITEM_TASK_ATTR | typeof ITEM_ID_ATTR,
  task: string | null,
) {
  // Found again each time: the document may have changed meanwhile.
  const item = findDocTaskItem(editor.state.doc, value, by);

  if (!item) return;

  const undo = loroUndoPluginKey.getState(editor.state)?.undoManager;
  undo?.setMergeInterval(0);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(item.pos, undefined, {
      ...item.node.attrs,
      [ITEM_TASK_ATTR]: task,
    }),
  );
  undo?.setMergeInterval(UNDO_MERGE_MS);
}

/**
 * Assigns the item with `itemId` to `agent`: a new task that the item points
 * at. The document is saved BEFORE the task, and the outbox sends a parent
 * before its child: when the server sees the task, the document already says
 * which item it is, so the notification can quote it.
 */
export async function assignDocItem(
  editor: Editor,
  store: Store,
  document: string,
  itemId: string,
  agent: string,
): Promise<void> {
  const item = findDocTaskItem(editor.state.doc, itemId, ITEM_ID_ATTR);

  if (!item) throw new Error('This item is no longer in the document');

  const task = await newDocTask(store, document, {
    assignees: [agent],
    done: !!item.node.attrs.checked,
  });
  setItemTask(editor, itemId, ITEM_ID_ATTR, task.subject);

  try {
    await (await store.getResource(document)).save(DOC_TASK_SAVE);
    await task.save(DOC_TASK_SAVE);
  } catch (error) {
    setItemTask(editor, itemId, ITEM_ID_ATTR, null);
    throw error;
  }
}

/** Removes the assignment of the item of `task`. Undo brings it back. */
export async function unassignDocItem(
  editor: Editor,
  store: Store,
  task: string,
): Promise<void> {
  const text = findDocTaskItem(editor.state.doc, task)?.node.firstChild
    ?.textContent;
  setItemTask(editor, task, ITEM_TASK_ATTR, null);
  await followDocItem(store, task, false, text);
}
