// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { DocTasks } from './DocTasks/docTasksExtension';
import { DocTaskHandlersRef, type AssignableItem } from './DocTasks/handlers';
import { assignLine, createTasks, describeTarget } from './editorTarget';

// jsdom has no layout; ProseMirror asks text ranges where to scroll.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const ME = 'did:ad:agent:me';
const GONE = 'did:ad:gone';
const isGone = (task: string) => task === GONE;

let editor: Editor;

afterEach(() => editor.destroy());

function setup(content: string) {
  const handlers = {
    assign: vi.fn(),
    assignTo: vi.fn(
      async (_editor: Editor, _item: AssignableItem, _person: string) =>
        undefined,
    ),
  };
  const element = document.createElement('div');
  document.body.append(element);
  editor = new Editor({
    element,
    extensions: [
      ...getDocumentCollaborationExtensions({} as never),
      DocTasks.configure({
        handlers: Object.assign(new DocTaskHandlersRef(), {
          current: handlers,
        }),
      }),
    ],
    content,
  });

  return handlers;
}

/** Selects from the start of `from` to the end of `to`; one word: a cursor. */
function select(from: string, to?: string) {
  const find = (text: string) => {
    let found = -1;
    editor.state.doc.descendants((node, pos) => {
      const at = node.isText ? node.text!.indexOf(text) : -1;
      if (found < 0 && at >= 0) found = pos + at;
    });

    return found;
  };

  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(
        editor.state.doc,
        find(from),
        to === undefined ? undefined : find(to) + to.length,
      ),
    ),
  );
}

const describeIt = () => describeTarget(editor, isGone);

const item = (text: string, task = '') =>
  `<li data-type="taskItem" data-checked="false" data-task="${task}"><p>${text}</p></li>`;
const checklist = (...items: string[]) =>
  `<ul data-type="taskList">${items.join('')}</ul>`;

describe('what a right-click in a document is about', () => {
  it('is the whole line without a selection, and only the selection with one', () => {
    setup('<p>Call the <b>plumber</b> today</p>');
    select('plumber');
    expect(describeIt()).toEqual({
      hasSelection: false,
      text: 'Call the plumber today',
      href: undefined,
      canLink: true,
      newTasks: 1,
      task: undefined,
      canAssign: true,
    });

    select('the', 'plumber');
    expect(describeIt()).toMatchObject({
      hasSelection: true,
      text: 'the plumber',
      newTasks: 1,
    });
  });

  it('puts every selected block on a line of its own', () => {
    setup('<h1>Plan</h1><ul><li><p>One</p></li><li><p>Two</p></li></ul>');
    select('Plan', 'Two');
    expect(describeIt()).toMatchObject({
      text: 'Plan\nOne\nTwo',
      newTasks: 3,
      canAssign: false,
    });
  });

  it('finds the link under the cursor or the selection, not beside it', () => {
    setup('<p>See <a href="https://example.com/a">the page</a> for more</p>');
    select('page');
    expect(describeIt().href).toBe('https://example.com/a');
    select('the', 'page');
    expect(describeIt().href).toBe('https://example.com/a');
    select('page', 'more');
    expect(describeIt().href).toBeUndefined();
    select('more');
    expect(describeIt().href).toBeUndefined();
  });

  it('knows the task of a line, unless it was deleted for good', () => {
    setup(checklist(item('Paint'), item('Plumb')));

    const setTask = (text: string, task: string) => {
      select(text);
      editor.commands.updateAttributes('taskItem', { task });
    };

    setTask('Paint', 'did:ad:t1');
    expect(describeIt()).toMatchObject({
      task: 'did:ad:t1',
      newTasks: 0,
      canAssign: true,
    });

    setTask('Plumb', GONE);
    expect(describeIt()).toMatchObject({ task: undefined, newTasks: 1 });
  });

  it.each([
    ['code', '<pre><code>Text</code></pre>'],
    ['a table', '<table><tr><td><p>Text</p></td></tr></table>'],
  ])('makes no task of %s', (_name, html) => {
    setup(html);
    select('Text');
    expect(describeIt()).toMatchObject({
      text: 'Text',
      newTasks: 0,
      canAssign: false,
    });
  });

  it('has no text on an empty line, and no task to make', () => {
    setup('<p></p>');
    expect(describeIt()).toMatchObject({ text: '', newTasks: 0 });
  });
});

describe('Create task', () => {
  const assignedTexts = (handlers: ReturnType<typeof setup>) =>
    handlers.assignTo.mock.calls.map(([, { itemId }, person]) => {
      let text: string | undefined;
      editor.state.doc.descendants(node => {
        if (node.attrs.itemId === itemId) text = node.firstChild?.textContent;
      });

      return [text, person];
    });

  it.each([
    ['paragraphs', '<p>One</p><p>Two</p><p>Three</p>'],
    [
      'a bulleted list',
      '<ul><li><p>One</p></li><li><p>Two</p></li><li><p>Three</p></li></ul>',
    ],
    [
      'a heading, a quote and a checklist item',
      `<h2>One</h2><blockquote><p>Two</p></blockquote>${checklist(item('Three'))}`,
    ],
  ])('makes a task of every line of %s, in order', async (_name, html) => {
    const handlers = setup(html);
    select('One', 'Three');
    await createTasks(editor, ME, isGone);
    expect(assignedTexts(handlers)).toEqual([
      ['One', ME],
      ['Two', ME],
      ['Three', ME],
    ]);
  });

  it('saves one at a time and skips a line that has a task', async () => {
    const handlers = setup(`<p>One</p>${checklist(item('Two'))}<p>Three</p>`);
    select('Two');
    editor.commands.updateAttributes('taskItem', { task: 'did:ad:t2' });
    let saving = 0;
    handlers.assignTo.mockImplementation(async () => {
      saving++;
      expect(saving).toBe(1);
      await new Promise(resolve => setTimeout(resolve));
      saving--;

      return undefined;
    });
    select('One', 'Three');
    await createTasks(editor, ME, isGone);
    expect(assignedTexts(handlers)).toEqual([
      ['One', ME],
      ['Three', ME],
    ]);
  });

  it('leaves out a line the selection only touches', async () => {
    const handlers = setup('<p>One</p><p>Two</p><p>Three</p>');
    const { doc } = editor.state;
    // From the end of "One" to the start of "Three".
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(doc, 4, 11)),
    );
    expect(describeIt()).toMatchObject({ newTasks: 1, canAssign: true });
    assignLine(editor);
    await vi.waitFor(() => expect(handlers.assign).toHaveBeenCalled());
    expect(editor.getText()).toContain('One');
    expect(editor.state.doc.child(1).type.name).toBe('taskList');
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
  });
});
