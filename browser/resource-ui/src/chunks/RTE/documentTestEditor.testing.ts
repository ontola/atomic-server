import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { getDocumentCollaborationExtensions } from './documentCollaborationExtensions.js';

/** A headless document editor with the real document extensions (jsdom). */
export function documentTestEditor(html: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);

  return new Editor({
    element,
    extensions: getDocumentCollaborationExtensions({} as never),
    content: html,
  });
}

/** Put the cursor in the first textblock whose text is `text`, at `offset`. */
export function placeCursor(editor: Editor, text: string, offset = 0): void {
  let pos = -1;
  editor.state.doc.descendants((node, nodePos) => {
    if (pos === -1 && node.isTextblock && node.textContent === text) {
      pos = nodePos + 1 + offset;
    }

    return pos === -1;
  });

  if (pos === -1) {
    throw new Error(`No textblock with text "${text}"`);
  }

  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)),
  );
}
