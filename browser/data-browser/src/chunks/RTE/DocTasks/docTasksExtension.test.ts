// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { DocTasks, ensureAssignableItem } from './docTasksExtension';
import {
  checkDocTask,
  DocTaskHandlersRef,
  FROM_TASK_META,
  type DocTaskHandlers,
} from './handlers';
import {
  dataBrowser,
  Resource,
  Store,
  taskSchema,
  type Agent,
} from '@tomic/react';
import { changeRoutineGoal } from '@tomic/lib';
import { assignAgent } from '@tomic/resource-ui/components/forms/ValueForm/AssignMeButton';
import {
  assignDocItem,
  assignedItems,
  checkedChanges,
  findDocTaskItem,
  findItemInLoroJson,
  unassignDocItem,
} from '../../../helpers/tasks/docTask';
import { setDueDate } from '../../../helpers/tasks/commentTask';

// jsdom has no layout; ProseMirror asks text ranges where to scroll.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

function setup(html: string) {
  const handlers: DocTaskHandlers = {
    assign: vi.fn(),
    checkedChanged: vi.fn(),
    opens: vi.fn(() => false),
    open: vi.fn(),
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
    expect(found!.node.textContent).toBe('Call the plumber');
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
      expect(handlers.assign).toHaveBeenCalledWith(
        e,
        expect.any(String),
        'did:ad:t1',
      ),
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

  it('a copy pasted is a new item, a cut pasted keeps its task once', () => {
    const { editor: e } = setup(`<p>End</p>${assignedList()}`);
    assign(e, 'did:ad:t1');
    const item = findDocTaskItem(e.state.doc, 'did:ad:t1')!;
    const html = `<ul data-type="taskList"><li data-type="taskItem" data-checked="false" data-task="did:ad:t1" data-item-id="i1"><p>Call the plumber</p></li></ul>`;

    const pasteAtEnd = () => {
      e.commands.setTextSelection(e.state.doc.content.size - 1);
      e.view.pasteHTML(html, new Event('paste') as never);
    };

    const tasks = () => {
      const found: unknown[] = [];
      e.state.doc.descendants(node => {
        if (node.type.name === 'taskItem') found.push(node.attrs.task);
      });

      return found;
    };

    // Copied: the item is still here, so the paste is a new item.
    pasteAtEnd();
    expect(tasks()).toEqual(['did:ad:t1', null]);
    expect(e.getHTML()).not.toContain('data-item-id');

    // Cut, then pasted: the same item moved, with its task; a second paste
    // of that cut is a copy.
    e.commands.setTextSelection({
      from: item.pos + 1,
      to: item.pos + item.node.nodeSize - 1,
    });
    e.view.someProp('handleDOMEvents', handlers =>
      handlers.cut?.(e.view, new Event('cut') as never),
    );
    // Its whole list: the item was the only one.
    e.commands.deleteRange({
      from: item.pos - 1,
      to: item.pos + item.node.nodeSize + 1,
    });
    expect(tasks()).toEqual([null]);
    pasteAtEnd();
    expect(tasks()).toEqual([null, 'did:ad:t1']);
    pasteAtEnd();
    expect(tasks()).toEqual([null, 'did:ad:t1', null]);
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
      e,
      'did:ad:t1',
      true,
    );
  });

  it.each([
    [{ target: 1, unit: '', personal: false }, [true]],
    [{ target: 2, unit: '', personal: false }, [false, true]],
    [{ target: 1, unit: '', personal: true }, [false, false]],
  ])(
    'after a click the box shows the shared state of %o',
    async (goal, boxes) => {
      const { editor: e, handlers } = setup(assignedList());
      const { repeat, routineLog } = taskSchema.properties;
      const store = new Store({ connect: false });
      vi.spyOn(store, 'getAgent').mockReturnValue({
        subject: 'atomic:agent:jo',
      } as Agent);
      const task = new Resource('did:ad:t1');
      task.setStore(store);
      vi.spyOn(task, 'save').mockResolvedValue(undefined as never);
      vi.spyOn(store, 'getResource').mockResolvedValue(task);
      await task.set(repeat, [taskSchema.intervals.weekly], false);
      changeRoutineGoal(task, goal);
      assign(e, 'did:ad:t1');
      const events = (task.get(routineLog) as unknown[]).length;

      for (const [index, box] of boxes.entries()) {
        const item = findDocTaskItem(e.state.doc, 'did:ad:t1')!;
        expect(item.node.attrs.checked).toBe(false);
        e.view.dispatch(
          e.state.tr.setNodeMarkup(item.pos, undefined, {
            ...item.node.attrs,
            checked: true,
          }),
        );
        await checkDocTask(store, e, 'did:ad:t1', true);
        expect([...assignedItems(e.state.doc).values()]).toEqual([box]);
        // A person's own goal is met by the first click.
        expect(task.get(routineLog)).toHaveLength(
          events + (goal.personal ? 1 : index + 1),
        );
      }

      await flush();
      // Only the clicks, not the box following the task.
      expect(handlers.checkedChanged).toHaveBeenCalledTimes(boxes.length);
    },
  );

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

describe('pressing a practice task', () => {
  function practice() {
    const made = setup(assignedList());
    assign(made.editor, 'did:ad:t1');
    vi.mocked(made.handlers.opens).mockReturnValue(true);
    const line = made.editor.view.dom.querySelector('li[data-task] p')!;

    // The words run from 0 to 100.
    const press = (x: number, up = x, init: MouseEventInit = {}) => {
      const at = (clientX: number) => ({
        bubbles: true,
        cancelable: true,
        clientX,
        clientY: 10,
        ...init,
      });
      const target = x > 100 ? line : line.querySelector('.doc-task-words')!;
      target.dispatchEvent(new MouseEvent('pointerdown', at(x)));
      target.dispatchEvent(new MouseEvent('click', at(up)));
    };

    return { ...made, press };
  }

  afterEach(() => vi.restoreAllMocks());

  it('opens it, once', () => {
    const { handlers, press } = practice();
    press(50);
    expect(handlers.open).toHaveBeenCalledExactlyOnceWith('did:ad:t1');
    expect(handlers.checkedChanged).not.toHaveBeenCalled();
  });

  it('leaves the words editable: beside them, a selection, or with the cursor in them', () => {
    const { editor: e, handlers, press } = practice();
    press(150);
    press(10, 80);
    press(50, 50, { shiftKey: true });
    cursorIn(e, 'Call the plumber');
    vi.spyOn(e.view, 'hasFocus').mockReturnValue(true);
    press(50);
    expect(handlers.open).not.toHaveBeenCalled();
  });

  it('does nothing on an ordinary assigned item', () => {
    const { handlers, press } = practice();
    vi.mocked(handlers.opens).mockReturnValue(false);
    press(50);
    expect(handlers.open).not.toHaveBeenCalled();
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

describe('assigning a document item', () => {
  const [ANNA, BERT, CAROL] = ['anna', 'bert', 'carol'].map(
    name => `did:ad:agent:${name}`,
  );

  it('gives the item a new task, saving the document first', async () => {
    const { editor: e } = setup('<p>Call the plumber</p>');
    cursorIn(e, 'Call the plumber');
    const { itemId } = ensureAssignableItem(e)!;
    const saved: string[] = [];
    const task = {
      subject: 'did:ad:t-new',
      save: async () => void saved.push('task'),
    };
    const store = {
      newResource: vi.fn(async () => task),
      getResource: async () => ({
        save: async () => void saved.push('document'),
      }),
    };

    await assignDocItem(e, store as never, 'did:ad:doc', itemId, ANNA);

    expect(store.newResource).toHaveBeenCalledWith({
      parent: 'did:ad:doc',
      propVals: {
        [dataBrowser.properties.about]: 'did:ad:doc',
        [taskSchema.properties.assignees]: [ANNA],
      },
    });
    expect(saved).toEqual(['document', 'task']);
    expect([...assignedItems(e.state.doc).keys()]).toEqual(['did:ad:t-new']);
  });

  it('keeps every assignee when the date changes or someone is added', async () => {
    const values = new Map<string, unknown>([
      [taskSchema.properties.assignees, [ANNA, BERT]],
    ]);
    const task = {
      get: (prop: string) => values.get(prop),
      set: async (prop: string, value: unknown) => void values.set(prop, value),
      save: async () => undefined,
    };

    await setDueDate(task as never, '2026-12-20');
    await assignAgent(task as never, taskSchema.properties.assignees, CAROL);

    expect(values.get(taskSchema.properties.assignees)).toEqual([
      ANNA,
      BERT,
      CAROL,
    ]);
  });

  it('removing the assignment clears the item and deletes its task', async () => {
    const { editor: e } = setup(assignedList());
    assign(e, 'did:ad:t1');
    const task = { subject: 'did:ad:t1', destroy: vi.fn(async () => {}) };

    await unassignDocItem(e, task as never);

    expect(assignedItems(e.state.doc).size).toBe(0);
    expect(task.destroy).toHaveBeenCalledOnce();
  });
});
