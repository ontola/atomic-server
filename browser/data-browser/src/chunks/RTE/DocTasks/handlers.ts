// @wc-ignore-file: meta keys, no UI text.
import type { Editor } from '@tiptap/react';

/** What the editor's React side does for the document's assigned items. */
export interface DocTaskHandlers {
  /** Open the picker for the item with this `itemId` (not assigned yet). */
  assign: (itemId: string) => void;
  /** Open the picker to change or remove the assignment of `task`. */
  edit: (task: string) => void;
  /** An assigned item was checked or unchecked here: its task follows. */
  checkedChanged: (task: string, checked: boolean) => void;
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

/** The handlers the `docTasks` extension of `editor` was given. */
export function docTaskHandlers(editor: Editor): DocTaskHandlers | undefined {
  const ext = editor.extensionManager.extensions.find(
    e => e.name === 'docTasks',
  );

  return (ext?.options as { handlers?: DocTaskHandlersRef } | undefined)
    ?.handlers?.current;
}
