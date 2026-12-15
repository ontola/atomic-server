import { useEffect } from 'react';
import type { Editor } from '@tiptap/react';
import {
  focusDocItem,
  useFocusedDocItemTask,
} from '../../../helpers/tasks/docItemFocus';
import { findDocTaskItem } from '../../../helpers/tasks/docTask';
import { setFocusedDocTask } from './docTasksExtension';

const HIGHLIGHT_MS = 3_000;

/**
 * Scrolls to the item opened from My tasks or a notification and highlights
 * it for a moment, as soon as the document has it (its body loads after the
 * editor).
 */
export function useFocusedDocItem(editor: Editor | null, ready: boolean) {
  const task = useFocusedDocItemTask();

  useEffect(() => {
    if (!editor || !ready || !task) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown = false;

    const tryShow = () => {
      if (shown || editor.isDestroyed) return;

      const item = findDocTaskItem(editor.state.doc, task);

      if (!item) return;

      // As the item spells it (`atomic:` or `did:ad:`).
      const attr = String(item.node.attrs.task);

      shown = true;
      editor.off('update', tryShow);
      // Outside the transaction that brought the item in.
      queueMicrotask(() => {
        if (editor.isDestroyed) return;
        setFocusedDocTask(editor, attr);
        editor.view.dom
          .querySelector(`li[data-task="${CSS.escape(attr)}"]`)
          ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        timer = setTimeout(() => {
          if (!editor.isDestroyed) setFocusedDocTask(editor, undefined);
          focusDocItem(undefined);
        }, HIGHLIGHT_MS);
      });
    };

    editor.on('update', tryShow);
    tryShow();

    return () => {
      editor.off('update', tryShow);
      if (timer) clearTimeout(timer);
    };
  }, [editor, ready, task]);
}
