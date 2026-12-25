// @wc-ignore-file: node and attribute names, no UI text.
import type { Node as PMNode } from '@tiptap/pm/model';
import type { Editor } from '@tiptap/react';
import { canonicalizeScheme } from '@tomic/lib';
import {
  dataBrowser,
  taskSchema,
  type JSONValue,
  type Resource,
  type Store,
} from '@tomic/react';
import {
  ITEM_ID_ATTR,
  ITEM_TASK_ATTR,
  taskOfItem,
} from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';

/**
 * A checklist item in a document can be assigned (`/assign`, Cmd/Ctrl+J). It
 * gets a task resource, a child of the document that is `about` the
 * document, and the item points at it with its `task` attribute
 * (`AssignableTaskItem`). Everything that needs the item (the chip, My
 * tasks, the notifier, opening it) finds it by that attribute. Done is the
 * task's `completed-at`; the item's checkbox follows it both ways
 * ({@link checkedChanges}, `DocTaskChip`). See `planning/tasks.md`.
 */

/** Whether an item's `task` attribute names `task`, in either spelling
 * (`atomic:` or the older `did:ad:`). */
export function sameTask(attr: unknown, task: string): boolean {
  return (
    typeof attr === 'string' &&
    !!attr &&
    canonicalizeScheme(attr) === canonicalizeScheme(task)
  );
}

/** A fresh, random item id. */
export function newItemId(): string {
  return crypto.randomUUID();
}

export interface DocTaskItem {
  /** Where the item node starts. */
  pos: number;
  node: PMNode;
}

/** The item with `task` (or, with `by: 'itemId'`, that item id). */
export function findDocTaskItem(
  doc: PMNode,
  value: string,
  by: typeof ITEM_TASK_ATTR | typeof ITEM_ID_ATTR = ITEM_TASK_ATTR,
): DocTaskItem | undefined {
  let found: DocTaskItem | undefined;

  doc.descendants((node, pos) => {
    if (found) return false;

    const match =
      by === ITEM_TASK_ATTR
        ? sameTask(node.attrs[by], value)
        : node.attrs[by] === value;

    if (node.type.name === 'taskItem' && match) {
      found = { pos, node };

      return false;
    }

    return true;
  });

  return found;
}

/** Every assigned item: task subject to whether it is checked. */
export function assignedItems(doc: PMNode): Map<string, boolean> {
  const items = new Map<string, boolean>();

  doc.descendants(node => {
    const task = taskOfItem(node);

    if (task) items.set(task, !!node.attrs.checked);
  });

  return items;
}

/**
 * The assigned items whose checkbox changed between two versions of the
 * document: their task should follow. An item that only got its task
 * (newly assigned) is not a change.
 */
export function checkedChanges(
  before: PMNode,
  after: PMNode,
): Array<{ task: string; checked: boolean }> {
  const old = assignedItems(before);
  const changes: Array<{ task: string; checked: boolean }> = [];

  for (const [task, checked] of assignedItems(after)) {
    const was = old.get(task);

    if (was !== undefined && was !== checked) changes.push({ task, checked });
  }

  return changes;
}

/**
 * The item `task` stands for in a document body as loro-prosemirror stores
 * it (`LoroDoc.toJSON().doc`: maps with `nodeName`, `attributes` and
 * `children`, text runs as strings): its first line and whether it is
 * checked. For My tasks, which has the document's Loro state but no editor.
 */
export function findItemInLoroJson(
  root: unknown,
  task: string,
): { text: string; checked: boolean } | undefined {
  if (!root || typeof root !== 'object') return undefined;

  const node = root as {
    nodeName?: unknown;
    attributes?: Record<string, unknown>;
    children?: unknown[];
  };

  if (
    node.nodeName === 'taskItem' &&
    sameTask(node.attributes?.[ITEM_TASK_ATTR], task)
  ) {
    const first = node.children?.[0];

    return {
      text: inlineText(first).trim(),
      checked: node.attributes?.checked === true,
    };
  }

  for (const child of node.children ?? []) {
    const found = findItemInLoroJson(child, task);

    if (found) return found;
  }

  return undefined;
}

function inlineText(node: unknown): string {
  if (typeof node === 'string') return node;

  if (!node || typeof node !== 'object') return '';

  const children = (node as { children?: unknown[] }).children;

  return Array.isArray(children) ? children.map(inlineText).join('') : '';
}

/**
 * The task of a newly assigned document item, not saved yet: a child of the
 * document, `about` it, with its assignees from the start, so
 * its one commit is the assignment the server tells them about. Done already
 * when the item was checked. Its subject is known before it is saved, so the
 * item can point at it first (see `assignDocItem`): the notifier then finds the
 * item when it sees the task.
 */
export async function newDocTask(
  store: Store,
  document: string,
  {
    assignees,
    done = false,
    propVals,
  }: {
    assignees: string[];
    done?: boolean;
    propVals?: Record<string, JSONValue>;
  },
): Promise<Resource> {
  const task = await store.newResource({
    parent: document,
    propVals: {
      ...propVals,
      [dataBrowser.properties.about]: document,
      [taskSchema.properties.assignees]: assignees,
      ...(done && { [taskSchema.properties.completedAt]: Date.now() }),
    },
  });

  return task;
}

/** Points the item with `value` (by `by`) at `task`, or at none with null. */
function setItemTask(
  editor: Editor,
  value: string,
  by: typeof ITEM_TASK_ATTR | typeof ITEM_ID_ATTR,
  task: string | null,
) {
  // Found again each time: the document may have changed meanwhile.
  const item = findDocTaskItem(editor.state.doc, value, by);

  if (!item) return;

  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(item.pos, undefined, {
      ...item.node.attrs,
      [ITEM_TASK_ATTR]: task,
    }),
  );
}

/**
 * Assigns the item with `itemId` to `agent`: a new task that the item points
 * at. The document is saved BEFORE the task: when the server sees the task,
 * the document already says which item it is, so the notification can quote
 * it.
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
    await (await store.getResource(document)).save();
    await task.save();
  } catch (error) {
    setItemTask(editor, itemId, ITEM_ID_ATTR, null);
    throw error;
  }
}

/** Removes the assignment of an item: it stops pointing at `task`, gone. */
export async function unassignDocItem(
  editor: Editor,
  task: Resource,
): Promise<void> {
  setItemTask(editor, task.subject, ITEM_TASK_ATTR, null);
  await task.destroy();
}
