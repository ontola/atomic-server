// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Editor, Extension } from '@tiptap/react';
import { LoroDoc, UndoManager } from 'loro-crdt';
import {
  LoroSyncPlugin,
  LoroUndoPlugin,
  redo,
  undo,
  type LoroDocType,
} from 'loro-prosemirror';
import { AtomicError, core, dataBrowser, ErrorType } from '@tomic/react';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import {
  assignedItems,
  findDocTaskItem,
  DocTaskGoneError,
  followDocItem,
  isRestoringDocTask,
} from '../../../helpers/tasks/docTask';
import { UNDO_MERGE_MS } from '../documentUndoSession';
import { unassignDocItem } from './assignment';
import { DocTasks } from './docTasksExtension';
import { DocTaskHandlersRef, type DocTaskHandlers } from './handlers';

// The app aliases Loro to its web build; these tests use Node WASM.
vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

// jsdom has no layout; ProseMirror asks text ranges where to scroll.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();

const TASK = 'did:ad:t1';
const DOC = 'did:ad:doc';
const { trashedFrom } = dataBrowser.properties;
let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

/** One task, moved by a store that only knows the Trash. */
function fakeStore({
  destroyed = false,
  mayTrash = true,
  driveError = undefined as Error | undefined,
} = {}) {
  const values = new Map<string, unknown>([
    [dataBrowser.properties.about, DOC],
  ]);
  const document = { save: vi.fn(async () => 'persisted') };
  const task = {
    get: (prop: string) => values.get(prop),
    set: async (prop: string, value: unknown) => void values.set(prop, value),
    destroy: vi.fn(async () => undefined),
  };
  const store = {
    getAgent: () => ({ subject: 'did:ad:agent:me' }),
    driveOfSubject: () => 'did:ad:drive',
    isDestroyed: () => destroyed,
    getResource: async (subject: string) =>
      subject === TASK
        ? task
        : subject === DOC
          ? document
          : {
              error: driveError,
              canWrite: async () => [mayTrash && !driveError],
            },
    getOrCreateTrashFolder: vi.fn(async () => 'did:ad:trash'),
    trash: vi.fn(async () => void values.set(trashedFrom, 'did:ad:doc')),
    restore: vi.fn(async () => void values.delete(trashedFrom)),
  };

  return { store: store as never, spies: store, task, document, values };
}

describe('undo of a removed assignment', () => {
  async function open() {
    const doc = new LoroDoc() as unknown as LoroDocType;
    const undoManager = new UndoManager(doc, { mergeInterval: UNDO_MERGE_MS });
    const assignmentMoved = vi.fn();
    const handlers = Object.assign(new DocTaskHandlersRef(), {
      current: { assignmentMoved, opens: () => false } as never as
        | DocTaskHandlers
        | undefined,
    });
    editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        ...getDocumentCollaborationExtensions({} as never),
        DocTasks.configure({ handlers }),
        Extension.create({
          name: 'loroSync',
          addProseMirrorPlugins: () => [
            LoroSyncPlugin({ doc }),
            LoroUndoPlugin({ doc, undoManager }),
          ],
        }),
      ],
    });
    await tick();
    editor.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'taskList',
          content: [
            {
              type: 'taskItem',
              attrs: { checked: false, itemId: 'i1', task: TASK },
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'Call the plumber' }],
                },
              ],
            },
          ],
        },
      ],
    });

    const run = async (command: typeof undo) => {
      command(editor!.state, editor!.view.dispatch.bind(editor!.view));
      await tick();
    };

    return { editor, assignmentMoved, run };
  }

  it('brings back only the assignment, and redo takes it away again', async () => {
    const { editor: e, assignmentMoved, run } = await open();
    const { store } = fakeStore();
    // Typed right before: it must not go with the assignment.
    e.commands.insertContentAt(
      findDocTaskItem(e.state.doc, TASK)!.pos + 2,
      'X',
    );
    await unassignDocItem(e, store, TASK);
    expect(assignedItems(e.state.doc).size).toBe(0);
    expect(assignmentMoved).not.toHaveBeenCalled();

    await run(undo);
    expect([...assignedItems(e.state.doc).keys()]).toEqual([TASK]);
    expect(e.getText()).toContain('XCall the plumber');
    expect(assignmentMoved.mock.calls).toEqual([
      [TASK, true, 'XCall the plumber'],
    ]);

    await run(redo);
    expect(assignedItems(e.state.doc).size).toBe(0);
    expect(assignmentMoved).toHaveBeenLastCalledWith(
      TASK,
      false,
      'XCall the plumber',
    );
  });

  it('keeps the task when the whole line leaves, and follows it once moved', async () => {
    const { editor: e, assignmentMoved, run } = await open();
    const { store } = fakeStore();
    e.commands.insertContentAt(e.state.doc.content.size, {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Below' }],
    });
    const pause = () => new Promise(r => setTimeout(r, UNDO_MERGE_MS + 100));

    await pause();
    const { pos, node } = findDocTaskItem(e.state.doc, TASK)!;
    e.commands.setTextSelection({ from: pos + 1, to: pos + node.nodeSize - 1 });
    // Cut, then pasted on the empty line.
    const html = `<ul data-type="taskList"><li data-type="taskItem" data-task="${TASK}"><p>Call the plumber</p></li></ul>`;
    e.view.someProp('handleDOMEvents', handlers =>
      handlers.cut?.(e.view, new Event('cut') as ClipboardEvent),
    );
    // Its whole list: the item was the only one.
    e.commands.deleteRange({ from: pos - 1, to: pos + node.nodeSize + 1 });
    expect(assignedItems(e.state.doc).size).toBe(0);
    await pause();
    e.commands.setTextSelection(1);
    e.view.pasteHTML(html, new Event('paste') as ClipboardEvent);
    expect([...assignedItems(e.state.doc).keys()]).toEqual([TASK]);
    expect(findDocTaskItem(e.state.doc, TASK)!.node.attrs.itemId).toBeTruthy();
    await tick();

    // Undo the paste, undo the cut, redo the cut, redo the paste.
    for (const command of [undo, undo, redo, redo]) await run(command);
    expect([...assignedItems(e.state.doc).keys()]).toEqual([TASK]);
    expect(
      assignmentMoved.mock.calls.filter(([, present]) => !present),
    ).toEqual([]);

    // The moved item still follows undo and redo of its assignment.
    await unassignDocItem(e, store, TASK);
    await run(undo);
    await run(redo);
    expect(assignmentMoved).toHaveBeenLastCalledWith(
      TASK,
      false,
      'Call the plumber',
    );
  });
});

describe('the task of a removed assignment', () => {
  it('goes to the Trash under the words of its item, and comes back', async () => {
    const { store, spies, document, values } = fakeStore();
    await followDocItem(store, TASK, false, 'Call the plumber');
    await followDocItem(store, TASK, true);

    expect(values.get(core.properties.name)).toBe('Call the plumber');
    // Stored on this device each time, not after a round trip to the server:
    // the page can be left in between, which kept the task in the Trash.
    const move = [TASK, 'did:ad:drive', { localFirst: true }];
    expect(spies.trash.mock.calls).toEqual([move]);
    expect(spies.restore.mock.calls).toEqual([move]);
    // The document says the same, without waiting for a pause in typing.
    expect(document.save.mock.calls).toEqual([
      [{ localFirst: true }],
      [{ localFirst: true }],
    ]);
    expect(values.has(trashedFrom)).toBe(false);
  });

  it('ends where the last undo or redo left it, without the steps between', async () => {
    const { store, spies, values } = fakeStore();
    let finish = () => {};
    spies.trash.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => (finish = resolve));
      values.set(trashedFrom, 'did:ad:doc');
    });
    const first = followDocItem(store, TASK, false);
    await tick();
    // Undo, redo and undo while the first move still runs.
    const rest = [true, false, true].map(present =>
      followDocItem(store, TASK, present),
    );
    finish();
    await Promise.all([first, ...rest]);

    expect(spies.trash).toHaveBeenCalledOnce();
    expect(spies.restore).toHaveBeenCalledOnce();
    expect(values.has(trashedFrom)).toBe(false);
  });

  it('stays put when undo comes while the Trash is still being made', async () => {
    const { store, spies, values } = fakeStore();
    let made = () => {};
    spies.getOrCreateTrashFolder.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => (made = resolve));

      return 'did:ad:trash';
    });
    const removed = followDocItem(store, TASK, false);
    await tick();
    const undone = followDocItem(store, TASK, true);
    made();
    await Promise.all([removed, undone]);

    expect(spies.trash).not.toHaveBeenCalled();
    expect(values.has(trashedFrom)).toBe(false);
  });

  it('is remembered as on its way back until that is stored', async () => {
    const { store, spies, values } = fakeStore();
    await followDocItem(store, TASK, false);
    expect(isRestoringDocTask(TASK)).toBe(false);

    let stored = () => {};
    spies.restore.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => (stored = resolve));
      values.delete(trashedFrom);
    });
    const undone = followDocItem(store, TASK, true);
    await tick();
    expect(isRestoringDocTask(TASK)).toBe(true);
    stored();
    await undone;
    expect(isRestoringDocTask(TASK)).toBe(false);
  });

  it('is not deleted when undo comes while the rights are checked', async () => {
    const { store, task } = fakeStore({ mayTrash: false });
    await Promise.all([
      followDocItem(store, TASK, false),
      Promise.resolve()
        .then(() => undefined)
        .then(() => followDocItem(store, TASK, true)),
    ]);

    expect(task.destroy).not.toHaveBeenCalled();
  });

  it('is deleted for someone who has no Trash to put it in', async () => {
    const { store, spies, task } = fakeStore({ mayTrash: false });
    await followDocItem(store, TASK, false);

    expect(spies.trash).not.toHaveBeenCalled();
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('is kept when the drive could not be read', async () => {
    const driveError = new Error('offline');
    const { store, spies, task } = fakeStore({ driveError });
    await expect(followDocItem(store, TASK, false)).rejects.toThrow('offline');

    expect(spies.trash).not.toHaveBeenCalled();
    expect(task.destroy).not.toHaveBeenCalled();
  });

  it('is deleted for someone who may not even read the drive', async () => {
    const driveError = new AtomicError('no', ErrorType.Unauthorized);
    const { store, task } = fakeStore({ driveError });
    await followDocItem(store, TASK, false);

    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('says so when it is gone for good', async () => {
    const { store } = fakeStore({ destroyed: true });
    await expect(followDocItem(store, TASK, true)).rejects.toThrow(
      DocTaskGoneError,
    );
  });
});
