// @wc-ignore-file: node and attribute names, no UI text.
import type { Node as PMNode } from '@tiptap/pm/model';
import { canonicalizeScheme, isUnauthorized } from '@tomic/lib';
import {
  core,
  dataBrowser,
  taskSchema,
  type JSONValue,
  type Resource,
  type SaveOptions,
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
    createdAt,
  }: {
    assignees: string[];
    done?: boolean;
    propVals?: Record<string, JSONValue>;
    /** See `createdAt` of `Store.newResource`. */
    createdAt?: number;
  },
): Promise<Resource> {
  const task = await store.newResource({
    parent: document,
    createdAt,
    propVals: {
      ...propVals,
      [dataBrowser.properties.about]: document,
      [taskSchema.properties.assignees]: assignees,
      ...(done && { [taskSchema.properties.completedAt]: Date.now() }),
    },
  });

  return task;
}

/** The task of an undone removal no longer exists; whoever shows it words it. */
export class DocTaskGoneError extends Error {}

/**
 * How an item's task is saved: on this device first, delivered after. The item
 * changes at once, and its task takes several saves (create, Trash, back).
 * Waiting for the server each time left seconds in which leaving the page lost
 * the new task, or left it in the Trash after undo.
 */
export const DOC_TASK_SAVE: SaveOptions = { localFirst: true };

const following = new Map<string, Promise<void>>();

const restoringKey = (task: string) =>
  `atomic.docTaskRestoring:${canonicalizeScheme(task)}`;

/** Remembers on this device that undo is bringing `task` back, until that is
 * stored: the page can be left before. */
function setRestoring(task: string, restoring: boolean): void {
  try {
    if (restoring) localStorage.setItem(restoringKey(task), '1');
    else localStorage.removeItem(restoringKey(task));
  } catch {
    // Without storage only leaving the page halfway is not made up for.
  }
}

/** Whether undo was bringing `task` back when the page was left. */
export function isRestoringDocTask(task: string): boolean {
  try {
    return localStorage.getItem(restoringKey(task)) !== null;
  } catch {
    return false;
  }
}

/**
 * Makes a task follow its item after the assignment was removed, or came back
 * with undo. Without an item it goes to the Trash rather than being deleted,
 * so undo can put the same task back, with its people, date and done state.
 * `text` is what the item says, to recognise the task by in the Trash.
 */
export function followDocItem(
  store: Store,
  task: string,
  present: boolean,
  text?: string,
): Promise<void> {
  setRestoring(task, present);

  // One after the other: undo can come while the task is still being moved.
  const replaced = () => following.get(task) !== next;
  const next: Promise<void> = (following.get(task) ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      // A later undo or redo is waiting already; only the last one counts.
      if (replaced()) return;

      await Promise.all([
        saveDocumentOf(store, task),
        present
          ? restoreDocTask(store, task)
          : trashDocTask(store, task, replaced, text),
      ]);

      if (present && !replaced()) setRestoring(task, false);
    });
  following.set(task, next);

  return next;
}

/** The document of `task`, now and not when typing pauses: it and the task must
 * agree on the assignment when the page is left. */
async function saveDocumentOf(store: Store, task: string): Promise<void> {
  const document = (await store.getResource(task)).get(
    dataBrowser.properties.about,
  );

  if (typeof document === 'string') {
    await (await store.getResource(document)).save(DOC_TASK_SAVE);
  }
}

async function restoreDocTask(store: Store, task: string): Promise<void> {
  if (store.isDestroyed(task)) {
    throw new DocTaskGoneError(task);
  }

  const resource = await store.getResource(task);

  if (resource.get(dataBrowser.properties.trashedFrom)) {
    await store.restore(task, store.driveOfSubject(task), DOC_TASK_SAVE);
  }
}

async function trashDocTask(
  store: Store,
  task: string,
  replaced: () => boolean,
  text?: string,
): Promise<void> {
  if (store.isDestroyed(task)) return;

  const resource = await store.getResource(task);

  if (resource.error || resource.get(dataBrowser.properties.trashedFrom)) {
    return;
  }

  const drive = store.driveOfSubject(task);
  const driveResource = await store.getResource(drive);
  const { error } = driveResource;

  // Unknown is not a no: the task would be deleted for good.
  if (error && !isUnauthorized(error)) throw error;

  const [mayTrash] = await driveResource.canWrite(store.getAgent()?.subject);

  if (replaced()) return;

  // Someone who may only write this document has no Trash to put it in.
  if (!mayTrash) {
    await resource.destroy();

    return;
  }

  // The first use makes the folder, which takes long enough to undo in. Then
  // the task has not moved, and leaving the page cannot lose it.
  await store.getOrCreateTrashFolder(drive, DOC_TASK_SAVE);
  if (replaced()) return;

  const name = text?.trim();
  if (name) await resource.set(core.properties.name, name);
  await store.trash(task, drive, DOC_TASK_SAVE);
}
