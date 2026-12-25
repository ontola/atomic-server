// @wc-ignore-file: meta keys, no UI text.
import type { Editor } from '@tiptap/react';
import { localDateKey, taskIsDone } from '@tomic/lib';
import type { Store } from '@tomic/react';
import { setDone } from '../../../helpers/tasks/done';
import { findDocTaskItem } from '../../../helpers/tasks/docTask';

/** What the editor's React side does for the document's assigned items. */
export interface DocTaskHandlers {
  /** Open the picker for the item with this `itemId` in `editor`, assigned
   *  to `task` already or not yet. */
  assign: (editor: Editor, itemId: string, task: string | undefined) => void;
  /** An assigned item was checked or unchecked here: its task follows. */
  checkedChanged: (editor: Editor, task: string, checked: boolean) => void;
  /** Whether a press on the item opens something: it is a practice task. */
  opens: (task: string) => boolean;
  open: (task: string) => void;
}

/**
 * Holds the handlers: the editor is built once, the component that fills
 * this in renders many times (`set` from an effect).
 */
export class DocTaskHandlersRef {
  current: DocTaskHandlers | undefined = undefined;

  set(handlers: DocTaskHandlers): void {
    this.current = handlers;
  }
}

/** Marks a checkbox change that came FROM the task, so it is not sent back. */
export const FROM_TASK_META = 'docTaskFromTask';

/** Makes the item's checkbox show the shared state of its task. */
export function setDocTaskChecked(
  editor: Editor,
  task: string,
  checked: boolean,
): void {
  if (editor.isDestroyed || !editor.isEditable) return;

  const item = findDocTaskItem(editor.state.doc, task);

  if (!item || !!item.node.attrs.checked === checked) return;

  editor.view.dispatch(
    editor.state.tr
      .setNodeMarkup(item.pos, undefined, { ...item.node.attrs, checked })
      .setMeta(FROM_TASK_META, true)
      .setMeta('addToHistory', false),
  );
}

/** A click on the box checks the task off for whoever clicked. The box then
 * shows what holds for everyone: one visit of several, or one person's own
 * goal, does not tick it. */
export async function checkDocTask(
  store: Store,
  editor: Editor,
  task: string,
  checked: boolean,
): Promise<void> {
  const resource = await store.getResource(task);
  if (resource.error) return;

  const today = localDateKey(new Date());

  if (taskIsDone(resource, today, store.getAgent()?.subject) !== checked)
    await setDone(resource, checked, store).catch(error =>
      store.notifyError(error as Error),
    );

  // Without an agent, only a shared goal can be done.
  setDocTaskChecked(editor, task, taskIsDone(resource, today));
}

/** The handlers the `docTasks` extension of `editor` was given. */
export function docTaskHandlers(editor: Editor): DocTaskHandlers | undefined {
  const ext = editor.extensionManager.extensions.find(
    e => e.name === 'docTasks',
  );

  return (ext?.options as { handlers?: DocTaskHandlersRef } | undefined)
    ?.handlers?.current;
}
