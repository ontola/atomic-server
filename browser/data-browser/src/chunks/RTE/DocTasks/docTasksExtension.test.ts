// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { DocTasks, ensureAssignableItem } from './docTasksExtension';
import {
  DocTaskHandlersRef,
  FROM_TASK_META,
  type DocTaskHandlers,
} from './handlers';
import {
  assignedItems,
  checkedChanges,
  findDocTaskItem,
  findItemInLoroJson,
  itemText,
} from '../../../helpers/tasks/docTask';

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

function setup(html: string) {
  const handlers: DocTaskHandlers = {
    assign: vi.fn(),
    edit: vi.fn(),
    checkedChanged: vi.fn(),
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
    content: html,
  });

  return { editor, handlers };
}

function cursorIn(target: Editor, text: string) {
  let pos = -1;
  target.state.doc.descendants((node, p) => {
    if (pos === -1 && node.isTextblock && node.textContent === text) {
      pos = p + 1;
    }

    return pos === -1;
  });
  target.view.dispatch(
    target.state.tr.setSelection(TextSelection.create(target.state.doc, pos)),
  );
}

const assignedList = (checked = false) =>
  `<p>Intro</p><ul data-type="taskList"><li data-type="taskItem" data-checked="${checked}"><p>Call the plumber</p></li></ul>`;

/** Gives the first checklist item `task`, as the picker does. */
function assign(target: Editor, task: string) {
  let pos = -1;
  target.state.doc.descendants((node, p) => {
    if (pos === -1 && node.type.name === 'taskItem') pos = p;

    return pos === -1;
  });
  const node = target.state.doc.nodeAt(pos)!;
  target.view.dispatch(
    target.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, task }),
  );
}

const flush = () => new Promise(resolve => queueMicrotask(() => resolve(0)));

describe('/assign in a document', () => {
  it('turns a paragraph into a checklist item with an id', () => {
    const { editor: e } = setup('<p>Call the plumber</p>');
    cursorIn(e, 'Call the plumber');

    const item = ensureAssignableItem(e);

    expect(item?.itemId).toMatch(/\w{8}-/);
    expect(item?.task).toBeUndefined();
    const found = findDocTaskItem(e.state.doc, item!.itemId, 'itemId');
    expect(found?.node.type.name).toBe('taskItem');
    expect(itemText(found!.node)).toBe('Call the plumber');
  });

  it('keeps the id and reports the task of an item that has them', () => {
    const { editor: e } = setup(assignedList());
    assign(e, 'did:ad:t1');
    cursorIn(e, 'Call the plumber');
    const first = ensureAssignableItem(e);
    const second = ensureAssignableItem(e);

    expect(second).toEqual(first);
    expect(first?.task).toBe('did:ad:t1');
  });

  it('Cmd/Ctrl+J on a line opens the picker and is not seen by the page', async () => {
    const { editor: e, handlers } = setup('<p>Write the report</p>');
    cursorIn(e, 'Write the report');
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);

    e.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'j',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    document.removeEventListener('keydown', onDocument);

    await vi.waitFor(() => expect(handlers.assign).toHaveBeenCalledTimes(1));
    expect(onDocument).not.toHaveBeenCalled();
    expect(assignedItems(e.state.doc).size).toBe(0);
    expect(e.state.doc.child(0).type.name).toBe('taskList');
  });

  it('Cmd/Ctrl+J on an assigned item opens it for editing', async () => {
    const { editor: e, handlers } = setup(assignedList());
    assign(e, 'did:ad:t1');
    cursorIn(e, 'Call the plumber');
    e.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'j', metaKey: true, bubbles: true }),
    );

    await vi.waitFor(() =>
      expect(handlers.edit).toHaveBeenCalledWith('did:ad:t1'),
    );
  });

  it('a new item made with Enter is not the same task', () => {
    const { editor: e } = setup(assignedList());
    assign(e, 'did:ad:t1');
    cursorIn(e, 'Call the plumber');
    e.commands.setTextSelection(
      findDocTaskItem(e.state.doc, 'did:ad:t1')!.pos + 18,
    );
    e.commands.splitListItem('taskItem');

    expect([...assignedItems(e.state.doc).keys()]).toEqual(['did:ad:t1']);
    expect(e.getHTML()).toContain('data-task="did:ad:t1"');
  });

  it('pasted HTML does not carry an assignment', () => {
    const { editor: e } = setup(
      '<ul data-type="taskList"><li data-type="taskItem" data-task="did:ad:t1" data-item-id="i1"><p>Copied</p></li></ul>',
    );

    expect(assignedItems(e.state.doc).size).toBe(0);
    expect(e.getHTML()).not.toContain('data-item-id');
  });

  it('checking an assigned item moves its task, once', async () => {
    const { editor: e, handlers } = setup(assignedList());
    assign(e, 'did:ad:t1');
    const item = findDocTaskItem(e.state.doc, 'did:ad:t1')!;
    e.view.dispatch(
      e.state.tr.setNodeMarkup(item.pos, undefined, {
        ...item.node.attrs,
        checked: true,
      }),
    );
    await flush();

    expect(handlers.checkedChanged).toHaveBeenCalledExactlyOnceWith(
      'did:ad:t1',
      true,
    );
  });

  it('a checkbox change that came from the task is not sent back', async () => {
    const { editor: e, handlers } = setup(assignedList());
    assign(e, 'did:ad:t1');
    const item = findDocTaskItem(e.state.doc, 'did:ad:t1')!;
    e.view.dispatch(
      e.state.tr
        .setNodeMarkup(item.pos, undefined, {
          ...item.node.attrs,
          checked: true,
        })
        .setMeta(FROM_TASK_META, true),
    );
    await flush();

    expect(handlers.checkedChanged).not.toHaveBeenCalled();
  });

  it('assigning an item is not a checkbox change', async () => {
    const { editor: e, handlers } = setup(assignedList(true));
    assign(e, 'did:ad:t1');
    await flush();

    expect(handlers.checkedChanged).not.toHaveBeenCalled();
  });
});

describe('doc task helpers', () => {
  it('checkedChanges lists only assigned items whose box changed', () => {
    const { editor: e } = setup(assignedList());
    assign(e, 'did:ad:t1');
    const before = e.state.doc;
    const item = findDocTaskItem(before, 'did:ad:t1')!;
    e.view.dispatch(
      e.state.tr.setNodeMarkup(item.pos, undefined, {
        ...item.node.attrs,
        checked: true,
      }),
    );

    expect(checkedChanges(before, e.state.doc)).toEqual([
      { task: 'did:ad:t1', checked: true },
    ]);
    expect(checkedChanges(e.state.doc, e.state.doc)).toEqual([]);
  });

  it('findItemInLoroJson reads the stored body', () => {
    const body = {
      nodeName: 'doc',
      children: [
        {
          nodeName: 'taskList',
          children: [
            {
              nodeName: 'taskItem',
              attributes: { checked: true, task: 'did:ad:t1' },
              children: [
                { nodeName: 'paragraph', children: ['Call ', 'the plumber'] },
                { nodeName: 'taskList', children: [] },
              ],
            },
          ],
        },
      ],
    };

    expect(findItemInLoroJson(body, 'did:ad:t1')).toEqual({
      text: 'Call the plumber',
      checked: true,
    });
    expect(findItemInLoroJson(body, 'did:ad:t2')).toBeUndefined();
    // The same task in the other spelling.
    expect(findItemInLoroJson(body, 'atomic:t1')?.text).toBe(
      'Call the plumber',
    );
    expect(findItemInLoroJson(undefined, 'did:ad:t1')).toBeUndefined();
  });
});
