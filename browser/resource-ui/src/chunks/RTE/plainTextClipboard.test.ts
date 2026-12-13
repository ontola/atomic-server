// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import {
  documentTestEditor,
  placeCursor,
} from './documentTestEditor.testing.js';

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

/** What a copy of the current selection puts on the clipboard. */
function copy(target: Editor) {
  const { view } = target;
  const slice: Slice = view.state.selection.content();
  const { dom, text } = view.serializeForClipboard(slice);

  return { text, html: dom.innerHTML };
}

function selectAll(target: Editor) {
  target.commands.selectAll();

  return copy(target);
}

function select(
  target: Editor,
  fromText: string,
  toText: string,
  toOffset = toText.length,
) {
  placeCursor(target, fromText);
  const from = target.state.selection.from;
  placeCursor(target, toText, toOffset);
  const to = target.state.selection.from;
  target.view.dispatch(
    target.state.tr.setSelection(
      TextSelection.create(target.state.doc, from, to),
    ),
  );

  return copy(target);
}

describe('copying a document as plain text', () => {
  it('puts one line per bullet, without blank lines', () => {
    editor = documentTestEditor(
      '<p>Shopping</p><ul><li><p>milk</p></li><li><p>eggs</p></li><li><p>bread</p></li></ul><p>Done</p>',
    );

    expect(selectAll(editor).text).toBe(
      'Shopping\n\n- milk\n- eggs\n- bread\n\nDone',
    );
  });

  it('copies part of a list as list lines', () => {
    editor = documentTestEditor(
      '<ul><li><p>milk</p></li><li><p>eggs</p></li><li><p>bread</p></li></ul>',
    );

    expect(select(editor, 'milk', 'eggs').text).toBe('- milk\n- eggs');
  });

  it('copies text inside one bullet as plain text', () => {
    editor = documentTestEditor('<ul><li><p>milk and eggs</p></li></ul>');
    placeCursor(editor, 'milk and eggs', 5);
    const from = editor.state.selection.from;
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, from, from + 3),
      ),
    );

    expect(copy(editor).text).toBe('and');
  });

  it('indents nested items and numbers ordered and task lists', () => {
    editor = documentTestEditor(
      '<ul><li><p>fruit</p><ul><li><p>apple</p></li><li><p>pear</p></li></ul></li><li><p>milk</p></li></ul>' +
        '<ol start="3"><li><p>three</p></li><li><p>four</p></li></ol>' +
        '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>done</p></li><li data-type="taskItem" data-checked="false"><p>todo</p></li></ul>',
    );

    expect(selectAll(editor).text).toBe(
      [
        '- fruit\n  - apple\n  - pear\n- milk',
        '3. three\n4. four',
        '- [x] done\n- [ ] todo',
      ].join('\n\n'),
    );
  });

  it('never writes runs of blank lines for empty paragraphs', () => {
    editor = documentTestEditor(
      '<p>one</p><p></p><p></p><p>two</p><ul><li><p></p></li><li><p>x</p></li></ul>',
    );

    const { text } = selectAll(editor);
    expect(text).toBe('one\n\ntwo\n\n-\n- x');
    expect(text).not.toMatch(/\n\n\n/);
  });

  it('keeps hard breaks and code blocks as they are', () => {
    editor = documentTestEditor('<p>a<br>b</p><pre><code>x\n\ny</code></pre>');

    expect(selectAll(editor).text).toBe('a\nb\n\nx\n\ny');
  });

  it('leaves the empty paragraph at the end of the document off the HTML', () => {
    editor = documentTestEditor(
      '<p>Shopping</p><ul><li><p>milk</p></li></ul><p>Done</p><p></p>',
    );

    const { html } = selectAll(editor);
    expect(html).toMatch(/<p>Done<\/p>$/);
    expect(html).not.toContain('<p></p>');
  });

  it('puts plain list HTML on the clipboard, without empty paragraphs', () => {
    editor = documentTestEditor(
      '<ul><li><p>milk</p></li><li><p>eggs</p></li></ul>',
    );

    const { html } = select(editor, 'milk', 'eggs');
    expect(html).toContain('<li><p>milk</p></li><li><p>eggs</p></li>');
    expect(html).not.toContain('<p></p>');
  });
});
