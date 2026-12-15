import { TaskItem } from '@tiptap/extension-list';
import type { Node as PMNode } from '@tiptap/pm/model';

/**
 * A checklist item that can be assigned (`/assign` in a document). Two extra
 * attributes, both stored by loro-prosemirror in the item's `attributes` map
 * like `checked`:
 *
 * - `itemId`: a stable id, given when the item is first assigned. It keeps
 *   pointing at the item while the assign picker is open, whatever else
 *   changes in the document.
 * - `task`: the task resource (`task/v1/assignees`, `due-date`,
 *   `completed-at`) that stands for the item, as a comment's task stands for
 *   the comment. The chip at the end of the item shows it.
 *
 * Neither is kept on Enter (the new item is a new task) or read from pasted
 * HTML (a copy is not the same task). Items without them, and documents
 * written before them, are ordinary checklist items. See `planning/tasks.md`.
 */
export const ITEM_ID_ATTR = 'itemId';
export const ITEM_TASK_ATTR = 'task';

export const AssignableTaskItem = TaskItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      [ITEM_ID_ATTR]: {
        default: null,
        keepOnSplit: false,
        parseHTML: () => null,
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes[ITEM_ID_ATTR]
            ? { 'data-item-id': attributes[ITEM_ID_ATTR] }
            : {},
      },
      [ITEM_TASK_ATTR]: {
        default: null,
        keepOnSplit: false,
        parseHTML: () => null,
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes[ITEM_TASK_ATTR]
            ? { 'data-task': attributes[ITEM_TASK_ATTR] }
            : {},
      },
    };
  },
});

/** The task subject an item points at, if it was assigned. */
export function taskOfItem(node: PMNode): string | undefined {
  const task = node.attrs[ITEM_TASK_ATTR];

  return node.type.name === 'taskItem' && typeof task === 'string' && task
    ? task
    : undefined;
}
