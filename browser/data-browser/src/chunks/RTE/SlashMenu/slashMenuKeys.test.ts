// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/react';
import {
  getDocumentCollaborationCoreExtensions,
  getDocumentCollaborationResourceAndFormattingExtensions,
} from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { ResourceCommands } from '../ResourceExtension/ResourceExtention';
import { SlashCommands, buildSuggestion } from './CommandsExtension';

let editor: Editor | undefined;

afterEach(() => editor?.destroy());

const settle = () => new Promise(resolve => setTimeout(resolve, 30));

it.each([
  ['/', SlashCommands, 'a checklist item', 'taskList', 'taskItem'],
  ['@', ResourceCommands, 'a checklist item', 'taskList', 'taskItem'],
  ['/', SlashCommands, 'a bullet', 'bulletList', 'listItem'],
])(
  'Enter in the %s menu picks an option',
  async (char, extension, _where, list, item) => {
    const onKeyDown = vi.fn(() => true);
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        // In the order of the document editor.
        ...getDocumentCollaborationCoreExtensions(),
        extension.configure({
          suggestion: {
            items: () => ['Assign'],
            render: () => ({ onKeyDown }),
          },
        }),
        ...getDocumentCollaborationResourceAndFormattingExtensions({} as never),
      ],
      content: {
        type: 'doc',
        content: [
          {
            type: list,
            content: [
              {
                type: item,
                content: [
                  {
                    type: 'paragraph',
                    content: [{ type: 'text', text: 'Install ' }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    editor.commands.setTextSelection(11);
    editor.commands.insertContent(`${char}as`);
    await settle();

    editor.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(onKeyDown).toHaveBeenCalledOnce();
    expect(editor.state.doc.firstChild!.childCount).toBe(1);
  },
);

it('lists what starts with the typed text first', async () => {
  const command = () => undefined;
  const { items } = buildSuggestion(document.body, [
    { id: 'assign', title: 'Assign', icon: () => null, command },
  ]);
  const found = await items!({ query: 'as', editor: {} as never } as never);

  expect(found.map(i => i.id)).toEqual(['assign', 'task-list']);
});
