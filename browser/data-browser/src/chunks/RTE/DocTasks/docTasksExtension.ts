// @wc-ignore-file: node names, attribute names and meta keys, no UI text.
import { Extension, ReactRenderer, type Editor } from '@tiptap/react';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { loroSyncPluginKey, loroUndoPluginKey } from 'loro-prosemirror';
import {
  ITEM_ID_ATTR,
  ITEM_TASK_ATTR,
  taskOfItem,
} from '@tomic/resource-ui/chunks/RTE/assignableTaskItem';
import {
  assignedItems,
  checkedChanges,
  findDocTaskItem,
  newItemId,
  sameTask,
} from '../../../helpers/tasks/docTask';
import { DocTaskChip, type DocTaskChipProps } from './DocTaskChip';
import {
  docTaskHandlers,
  FROM_TASK_META,
  DocTaskHandlersRef,
  type AssignableItem,
} from './handlers';

export interface DocTasksOptions {
  /** Filled in by the editor's component; read when something happens. */
  handlers: DocTaskHandlersRef;
}

const docTasksKey = new PluginKey<DocTasksState>('docTasks');

interface DocTasksState {
  decorations: DecorationSet;
  /** The item just opened from My tasks or a notification. */
  focused?: string;
}

/** Around the words of an assigned item's first line. */
const WORDS = 'doc-task-words';

interface Press {
  task: string;
  x: number;
  y: number;
  touch: boolean;
}

/**
 * The practice task whose words are pressed. Pressing them opens it, like a
 * link. To edit them, press beside them first: with the cursor in the item
 * they are ordinary text.
 */
function pressOnItem(
  view: EditorView,
  event: PointerEvent,
  handlers: DocTaskHandlersRef,
): Press | undefined {
  const { target } = event;
  if (event.button !== 0 || !(target instanceof Element)) return undefined;

  const item = target.closest('li[data-task]');
  const task = item?.getAttribute('data-task');

  if (
    !task ||
    !target.closest(`.${WORDS}`) ||
    target.closest('a') ||
    !handlers.current?.opens(task)
  )
    return undefined;

  const editing =
    view.hasFocus() &&
    sameTask(itemAtSelection(view.state)?.node.attrs[ITEM_TASK_ATTR], task);

  return editing
    ? undefined
    : {
        task,
        x: event.clientX,
        y: event.clientY,
        touch: event.pointerType === 'touch',
      };
}

/** Not a drag that selects text, nor a click with a modifier key. */
function isPlainClick(press: Press, event: MouseEvent): boolean {
  return (
    !(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) &&
    Math.hypot(event.clientX - press.x, event.clientY - press.y) < 5
  );
}

const isRemote = (meta: { type?: string } | undefined) =>
  meta?.type === 'non-local-updates' || meta?.type === 'update-state';

/**
 * Assigned checklist items in a document (`/assign`, Cmd/Ctrl+J): a chip at
 * the end of each assigned item (`DocTaskChip`), the item's checkbox kept in
 * step with its task's done state, and the highlight of an item that was
 * opened from elsewhere. The data is `AssignableTaskItem`'s `task` attribute.
 */
export const DocTasks = Extension.create<DocTasksOptions>({
  name: 'docTasks',

  addOptions() {
    return { handlers: new DocTaskHandlersRef() };
  },

  addProseMirrorPlugins() {
    const editor = this.editor;
    const handlers = this.options.handlers;
    let press: Press | undefined;

    return [
      new Plugin<DocTasksState>({
        key: docTasksKey,
        state: {
          init: (_, state) => ({
            decorations: buildDecorations(state.doc, editor, undefined),
          }),
          apply: (tr, value, _old, newState) => {
            const focusMeta = tr.getMeta(docTasksKey) as
              | { focused?: string }
              | undefined;
            const focused = focusMeta ? focusMeta.focused : value.focused;

            if (!tr.docChanged && focused === value.focused) return value;

            return {
              focused,
              decorations: buildDecorations(newState.doc, editor, focused),
            };
          },
        },
        props: {
          decorations: state => docTasksKey.getState(state)?.decorations,
          handleDOMEvents: {
            pointerdown: (view, event) => {
              press = pressOnItem(view, event, handlers);

              return false;
            },
            mousedown: (_view, event) => {
              // A tap must not bring up the keyboard on its way out.
              if (!press?.touch) return false;
              event.preventDefault();

              return true;
            },
            click: (_view, event) => {
              const pressed = press;
              press = undefined;
              if (!pressed || !isPlainClick(pressed, event)) return false;
              event.preventDefault();
              handlers.current?.open(pressed.task);

              return true;
            },
          },
          handleKeyDown: (view, event) => {
            if (
              (event.metaKey || event.ctrlKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === 'j'
            ) {
              if (!view.editable) return false;
              // Cmd/Ctrl+J opens the resource menu elsewhere; on a line of a
              // document it assigns that line. Stopped here, so the menu's
              // document listener does not see it.
              event.stopPropagation();
              startDocAssign(editor);

              return true;
            }

            return false;
          },
        },
        appendTransaction: (transactions, oldState, newState) => {
          if (loroUndoPluginKey.getState(newState)?.isUndoing.current)
            followUndo(oldState.doc, newState.doc, handlers);

          const local = transactions.some(
            tr =>
              tr.docChanged &&
              !isRemote(tr.getMeta(loroSyncPluginKey)) &&
              !tr.getMeta(FROM_TASK_META),
          );

          if (!local) return null;

          const changes = checkedChanges(oldState.doc, newState.doc);

          if (changes.length > 0) {
            // After the transaction, not inside it: the task is saved.
            queueMicrotask(() => {
              for (const { task, checked } of changes) {
                handlers.current?.checkedChanged(editor, task, checked);
              }
            });
          }

          return null;
        },
      }),
    ];
  },
});

/**
 * The assignments that undo or redo brought back or took away. An item whose
 * whole line left the document (undo of a paste, redo of a deletion) keeps its
 * task, as when the line is cut or deleted by hand.
 */
function followUndo(
  before: PMNode,
  after: PMNode,
  handlers: DocTaskHandlersRef,
): void {
  const old = assignedItems(before);
  const now = assignedItems(after);

  const move = (task: string, present: boolean) => {
    const text = findDocTaskItem(present ? after : before, task)?.node
      .firstChild?.textContent;
    // After the transaction, not inside it: the task is saved.
    queueMicrotask(() =>
      handlers.current?.assignmentMoved(task, present, text),
    );
  };

  for (const task of old.keys()) {
    const id = findDocTaskItem(before, task)?.node.attrs[ITEM_ID_ATTR];
    if (!now.has(task) && id && findDocTaskItem(after, id, ITEM_ID_ATTR))
      move(task, false);
  }

  for (const task of now.keys()) if (!old.has(task)) move(task, true);
}

/** Highlights the item of `task` for a moment (or stops, with undefined). */
export function setFocusedDocTask(
  editor: Editor,
  task: string | undefined,
): void {
  editor.view.dispatch(
    editor.state.tr
      .setMeta(docTasksKey, { focused: task })
      .setMeta('addToHistory', false),
  );
}

/** The checklist item the cursor is in: its position and node. */
function itemAtSelection(
  state: EditorState,
): { pos: number; node: PMNode } | undefined {
  const { $from } = state.selection;

  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);

    if (node.type.name === 'taskItem') {
      return { pos: $from.before(depth), node };
    }
  }

  return undefined;
}

/**
 * Makes the line the cursor is on a checklist item (if it is not one) with
 * an `itemId`, and returns that item. Undefined where no checklist item can
 * be made (a code block, a table).
 */
export function ensureAssignableItem(
  editor: Editor,
): AssignableItem | undefined {
  let item = itemAtSelection(editor.state);

  if (!item) {
    editor.chain().focus().toggleTaskList().run();
    item = itemAtSelection(editor.state);
  }

  if (!item) return undefined;

  const task = item.node.attrs[ITEM_TASK_ATTR] as string | null;
  let itemId = item.node.attrs[ITEM_ID_ATTR] as string | null;

  if (!itemId) {
    itemId = newItemId();
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(item.pos, undefined, {
        ...item.node.attrs,
        [ITEM_ID_ATTR]: itemId,
      }),
    );
  }

  return { itemId, task: task ?? undefined };
}

/**
 * `/assign` and Cmd/Ctrl+J: the line becomes an assignable checklist item and
 * the picker opens for it, or for its assignment when it already has one.
 */
export function startDocAssign(editor: Editor): void {
  const handlers = docTaskHandlers(editor);
  const item = ensureAssignableItem(editor);

  if (!item || !handlers) return;

  const open = () => handlers.assign(editor, item);

  // After the editor's own focus (`focus()` in a command lands on the next
  // frame), so the picker's search box keeps it.
  requestAnimationFrame(() => requestAnimationFrame(open));
}

const renderers = new WeakMap<
  HTMLElement,
  ReactRenderer<unknown, DocTaskChipProps>
>();

function buildDecorations(
  doc: PMNode,
  editor: Editor,
  focused: string | undefined,
): DecorationSet {
  const decorations: Decoration[] = [];

  doc.descendants((node, pos) => {
    const task = taskOfItem(node);

    if (!task) return true;

    if (focused && sameTask(task, focused)) {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: 'doc-task-focused',
        }),
      );
    }

    const first = node.firstChild;

    if (first?.isTextblock) {
      // The end of the item's first line.
      const at = pos + 2 + first.content.size;
      decorations.push(
        Decoration.inline(pos + 2, at, { class: WORDS }),
        Decoration.widget(at, () => chipElement(editor, task), {
          // The same chip for the same task: kept, not rebuilt, as the
          // document changes around it.
          key: `doc-task:${task}`,
          side: 1,
          ignoreSelection: true,
          stopEvent: () => true,
          destroy: dom => {
            renderers.get(dom as HTMLElement)?.destroy();
            renderers.delete(dom as HTMLElement);
          },
        }),
      );
    }

    return true;
  });

  return DecorationSet.create(doc, decorations);
}

function chipElement(editor: Editor, task: string): HTMLElement {
  const renderer = new ReactRenderer<unknown, DocTaskChipProps>(DocTaskChip, {
    editor,
    props: { editor, task },
    as: 'span',
    className: 'doc-task-chip-host',
  });
  renderer.element.contentEditable = 'false';
  renderers.set(renderer.element, renderer);

  return renderer.element;
}
