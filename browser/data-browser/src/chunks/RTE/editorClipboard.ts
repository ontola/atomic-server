import type { EditorView } from '@tiptap/pm/view';
import toast from 'react-hot-toast';
import { displayShortcut, shortcuts } from '../../actions/shortcuts';

/** Through the editor's own clipboard handling, like the keyboard shortcut. */
export function copyOrCut(view: EditorView, command: 'copy' | 'cut'): void {
  view.focus();
  document.execCommand(command);
}

/** Pastes what is on the clipboard as Cmd/Ctrl+V does: rich text, plain text
 *  or an image. A browser may refuse to show a page the clipboard. */
export async function paste(view: EditorView, plain = false): Promise<void> {
  try {
    if (plain) {
      const text = await navigator.clipboard.readText();
      if (text) view.pasteText(text);

      return;
    }

    view.dom.dispatchEvent(pasteEvent(await readClipboard()));
  } catch {
    const keys = displayShortcut(shortcuts.paste).toUpperCase();
    toast.error(
      `Your browser does not let this menu paste. Press ${keys} instead.`,
    );
  }
}

function pasteEvent(clipboardData: DataTransfer): ClipboardEvent {
  const event = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
  });

  // Firefox ignores `clipboardData` in the options above.
  return Object.defineProperty(event, 'clipboardData', {
    value: clipboardData,
  });
}

async function readClipboard(): Promise<DataTransfer> {
  const data = new DataTransfer();

  for (const item of await navigator.clipboard.read()) {
    for (const type of item.types) {
      const blob = await item.getType(type);

      if (type.startsWith('image/')) {
        const name = `image.${type.slice('image/'.length)}`;
        data.items.add(new File([blob], name, { type }));
      } else if (type === 'text/html' || type === 'text/plain') {
        data.setData(type, await blob.text());
      }
    }
  }

  return data;
}
