// @vitest-environment jsdom
import type { EditorView } from '@tiptap/pm/view';
import { expect, it, vi } from 'vitest';
import { paste } from './editorClipboard';

it('hands the editor the clipboard where the event itself drops it, as in Firefox', async () => {
  class FakeTransfer {
    private data: Record<string, string> = {};
    public setData = (type: string, value: string) => {
      this.data[type] = value;
    };
    public getData = (type: string) => this.data[type];
  }

  vi.stubGlobal('DataTransfer', FakeTransfer);
  vi.stubGlobal('ClipboardEvent', class extends Event {});
  vi.stubGlobal('navigator', {
    ...navigator,
    clipboard: {
      read: async () => [
        {
          types: ['text/html'],
          getType: async () => ({ text: async () => '<b>Hi</b>' }),
        },
      ],
    },
  });

  const dom = document.createElement('div');
  const pasted = vi.fn();
  dom.addEventListener('paste', event =>
    pasted(event.clipboardData?.getData('text/html')),
  );

  await paste({ dom } as unknown as EditorView);
  expect(pasted).toHaveBeenCalledWith('<b>Hi</b>');
  vi.unstubAllGlobals();
});
