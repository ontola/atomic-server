import { TaskItem } from '@tiptap/extension-list';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';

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
 * One task has one item. Enter does not keep either attribute (the new item
 * is a new task). Pasted or dropped content keeps `task` only when it MOVES
 * the item within this editor: a drag that moves it, or a paste of an item
 * this editor cut that is not in the document (any more). A copy, a second
 * paste of the same cut, or content from another document is a new,
 * unassigned item. Items without them, and documents written before them,
 * are ordinary checklist items. See `planning/tasks.md`.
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
        parseHTML: (element: HTMLElement) => element.getAttribute('data-task'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes[ITEM_TASK_ATTR]
            ? { 'data-task': attributes[ITEM_TASK_ATTR] }
            : {},
      },
    };
  },

  addProseMirrorPlugins() {
    // The tasks of the items this editor last cut.
    let cut = new Set<string>();

    return [
      ...(this.parent?.() ?? []),
      new Plugin({
        props: {
          handleDOMEvents: {
            cut: view => {
              cut = tasksIn(view.state.selection.content().content);

              return false;
            },
          },
          transformPasted: (slice, view) => {
            if (view.dragging?.move) return slice;

            const inDoc = tasksIn(view.state.doc.content);
            const keep = (task: string) => cut.has(task) && !inDoc.has(task);

            return new Slice(
              withoutCopiedTasks(slice.content, keep),
              slice.openStart,
              slice.openEnd,
            );
          },
        },
      }),
    ];
  },
});

/** The task subject an item points at, if it was assigned. */
export function taskOfItem(node: PMNode): string | undefined {
  const task = node.attrs[ITEM_TASK_ATTR];

  return node.type.name === 'taskItem' && typeof task === 'string' && task
    ? task
    : undefined;
}

function tasksIn(fragment: Fragment): Set<string> {
  const tasks = new Set<string>();
  fragment.descendants(node => {
    const task = taskOfItem(node);
    if (task) tasks.add(task);
  });

  return tasks;
}

function withoutCopiedTasks(
  fragment: Fragment,
  keep: (task: string) => boolean,
): Fragment {
  const nodes: PMNode[] = [];
  fragment.forEach(node => {
    if (node.isText) {
      nodes.push(node);

      return;
    }

    const task = taskOfItem(node);
    // A moved item loses its id on the clipboard. Undo needs one to tell a
    // removed assignment from a removed line.
    const attrs = task
      ? keep(task)
        ? { ...node.attrs, [ITEM_ID_ATTR]: crypto.randomUUID() }
        : { ...node.attrs, [ITEM_TASK_ATTR]: null }
      : node.attrs;
    nodes.push(
      node.type.create(
        attrs,
        withoutCopiedTasks(node.content, keep),
        node.marks,
      ),
    );
  });

  return Fragment.from(nodes);
}
