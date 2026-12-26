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
import { core, dataBrowser } from '@tomic/react';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import {
  assignedItems,
  findDocTaskItem,
  DocTaskGoneError,
  followDocItem,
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
const { trashedFrom } = dataBrowser.properties;
let editor: Editor | undefined;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

/** One task, moved by a store that only knows the Trash. */
function fakeStore({ destroyed = false, mayTrash = true } = {}) {
  const values = new Map<string, unknown>();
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
      subject === TASK ? task : { canWrite: async () => [mayTrash] },
    trash: vi.fn(async () => void values.set(trashedFrom, 'did:ad:doc')),
    restore: vi.fn(async () => void values.delete(trashedFrom)),
  };

  return { store: store as never, spies: store, task, values };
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
});

describe('the task of a removed assignment', () => {
  it('goes to the Trash under the words of its item, and comes back', async () => {
    const { store, spies, values } = fakeStore();
    // Undo before the first move is done.
    await Promise.all([
      followDocItem(store, TASK, false, 'Call the plumber'),
      followDocItem(store, TASK, true),
    ]);

    expect(values.get(core.properties.name)).toBe('Call the plumber');
    expect(spies.trash).toHaveBeenCalledOnce();
    expect(spies.restore).toHaveBeenCalledOnce();
    expect(values.has(trashedFrom)).toBe(false);
  });

  it('is deleted for someone who has no Trash to put it in', async () => {
    const { store, spies, task } = fakeStore({ mayTrash: false });
    await followDocItem(store, TASK, false);

    expect(spies.trash).not.toHaveBeenCalled();
    expect(task.destroy).toHaveBeenCalledOnce();
  });

  it('says so when it is gone for good', async () => {
    const { store } = fakeStore({ destroyed: true });
    await expect(followDocItem(store, TASK, true)).rejects.toThrow(
      DocTaskGoneError,
    );
  });
});
