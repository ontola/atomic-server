// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import {
  documentTestEditor,
  placeCursor,
} from './documentTestEditor.testing.js';

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

/** What a key press and an Android keyboard's delete both end up as. */
const backspace = (target: Editor) =>
  target.view.dom.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Backspace',
      keyCode: 8,
      bubbles: true,
      cancelable: true,
    }),
  );

/** The trailing-node extension always keeps an empty paragraph at the end. */
const html = (target: Editor) => target.getHTML().replace(/<p><\/p>$/, '');

const cursorText = (target: Editor) => {
  const { $from } = target.state.selection;

  return { text: $from.parent.textContent, offset: $from.parentOffset };
};

describe('Backspace in a bulleted list', () => {
  it('removes an empty item between two items without splitting the list', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li><li><p></p></li><li><p>three</p></li></ul>',
    );
    placeCursor(editor, '');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>one</p></li><li><p>three</p></li></ul>',
    );
    expect(cursorText(editor)).toEqual({ text: 'one', offset: 3 });
  });

  it('removes an empty nested item and keeps the outer list whole', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p><ul><li><p>a</p></li><li><p></p></li><li><p>b</p></li></ul></li><li><p>two</p></li></ul>',
    );
    placeCursor(editor, '');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>one</p><ul><li><p>a</p></li><li><p>b</p></li></ul></li><li><p>two</p></li></ul>',
    );
    expect(cursorText(editor)).toEqual({ text: 'a', offset: 1 });
  });

  it('works the same in ordered and task lists', () => {
    editor = documentTestEditor(
      '<ol><li><p>one</p></li><li><p></p></li><li><p>three</p></li></ol>',
    );
    placeCursor(editor, '');
    backspace(editor);
    expect(html(editor)).toBe(
      '<ol><li><p>one</p></li><li><p>three</p></li></ol>',
    );
    editor.destroy();

    editor = documentTestEditor(
      '<ul data-type="taskList"><li data-type="taskItem"><p>one</p></li><li data-type="taskItem"><p></p></li><li data-type="taskItem"><p>three</p></li></ul>',
    );
    placeCursor(editor, '');
    backspace(editor);
    const list = editor.state.doc.firstChild!;
    expect(list.type.name).toBe('taskList');
    expect(list.childCount).toBe(2);
    expect(list.textContent).toBe('onethree');
  });

  it('joins a paragraph between two lists into the list above and merges them', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li></ul><p>two</p><ul><li><p>three</p></li></ul>',
    );
    placeCursor(editor, 'two');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>onetwo</p></li><li><p>three</p></li></ul>',
    );
    expect(cursorText(editor)).toEqual({ text: 'onetwo', offset: 3 });
  });

  it('merges the lists around an empty paragraph', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li></ul><p></p><ul><li><p>three</p></li></ul>',
    );
    placeCursor(editor, '');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>one</p></li><li><p>three</p></li></ul>',
    );
  });

  it('still turns an item with text into a paragraph', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li><li><p>two</p></li><li><p>three</p></li></ul>',
    );
    placeCursor(editor, 'two');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>one</p></li></ul><p>two</p><ul><li><p>three</p></li></ul>',
    );

    // A second Backspace puts it back.
    backspace(editor);
    expect(html(editor)).toBe(
      '<ul><li><p>onetwo</p></li><li><p>three</p></li></ul>',
    );
  });

  it('still ends the list from an empty last item', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li><li><p></p></li></ul><p>after</p>',
    );
    placeCursor(editor, '');
    backspace(editor);

    expect(html(editor)).toBe(
      '<ul><li><p>one</p></li></ul><p></p><p>after</p>',
    );
  });

  it('leaves Backspace inside text alone', () => {
    editor = documentTestEditor(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul>',
    );
    placeCursor(editor, 'two', 2);
    expect(
      editor.view.someProp('handleKeyDown', f =>
        f(
          editor!.view,
          new KeyboardEvent('keydown', { key: 'Backspace', keyCode: 8 }),
        ),
      ),
    ).toBeFalsy();
  });
});
