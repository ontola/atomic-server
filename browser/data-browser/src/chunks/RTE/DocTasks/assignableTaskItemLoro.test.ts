// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSchema } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { StarterKit } from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { LoroDoc } from 'loro-crdt';
import { LoroSyncPlugin, type LoroDocType } from 'loro-prosemirror';
import { getDocumentCollaborationExtensions } from '@tomic/resource-ui/chunks/RTE/documentCollaborationExtensions';
import { findItemInLoroJson } from '../../../helpers/tasks/docTask';

// The app aliases Loro to its web build; these tests use Node WASM.
vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

/** The schema of this version: checklist items with `itemId` and `task`. */
const current = getSchema(getDocumentCollaborationExtensions({} as never));
/** A client from before assignable items: a plain TaskItem. */
const old = getSchema([
  StarterKit.configure({ undoRedo: false }),
  TaskList,
  TaskItem.configure({ nested: true }),
]);

type TestView = {
  state: EditorState;
  isDestroyed: boolean;
  dispatch(transaction: Transaction): void;
};

async function editor(schema: Schema, doc: LoroDocType) {
  const sync = LoroSyncPlugin({ doc });
  const view: TestView = {
    state: EditorState.create({ schema, plugins: [sync] }),
    isDestroyed: false,
    dispatch(transaction: Transaction) {
      this.state = this.state.applyTransaction(transaction).state;
    },
  };
  const lifecycle = sync.spec.view!(view as unknown as EditorView);
  await vi.runOnlyPendingTimersAsync();

  return {
    view,
    destroy: () => {
      view.isDestroyed = true;
      lifecycle.destroy?.();
    },
  };
}

const body = (doc: LoroDocType) => doc.getMap('doc').toJSON();

/** A document with an assigned item, written by this version. */
async function assignedDocument() {
  const doc = new LoroDoc() as unknown as LoroDocType;
  const writer = await editor(current, doc);
  const content = current.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Intro' }] },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: false, itemId: 'i1', task: 'did:ad:task1' },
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
  writer.view.dispatch(
    writer.view.state.tr.replaceWith(
      0,
      writer.view.state.doc.content.size,
      content.content,
    ),
  );
  writer.destroy();

  return doc;
}

/** A second client of `doc`, with `schema`. */
async function reopen(doc: LoroDocType, schema: Schema) {
  const copy = new LoroDoc() as unknown as LoroDocType;
  copy.import(doc.export({ mode: 'snapshot' }));

  return { copy, client: await editor(schema, copy) };
}

const textPos = (state: EditorState, text: string) => {
  let pos = -1;
  state.doc.descendants((node, p) => {
    if (pos === -1 && node.isText && node.text?.includes(text)) pos = p;

    return pos === -1;
  });

  return pos;
};

afterEach(() => {
  vi.useRealTimers();
});

describe('assignable checklist items in the Loro document', () => {
  it('stores itemId and task as ordinary node attributes', async () => {
    vi.useFakeTimers();
    const doc = await assignedDocument();

    expect(findItemInLoroJson(body(doc), 'did:ad:task1')).toEqual({
      text: 'Call the plumber',
      checked: false,
    });
    const reopened = await reopen(doc, current);
    const item = reopened.client.view.state.doc.child(1).child(0);
    expect(item.attrs).toMatchObject({ itemId: 'i1', task: 'did:ad:task1' });
    reopened.client.destroy();
  });

  it('opens in a client that does not know the attributes', async () => {
    vi.useFakeTimers();
    const doc = await assignedDocument();
    const { client } = await reopen(doc, old);

    // The unknown attributes are dropped from its view, not an error.
    const item = client.view.state.doc.child(1).child(0);
    expect(item.type.name).toBe('taskItem');
    expect(item.textContent).toBe('Call the plumber');
    expect(item.attrs).toEqual({ checked: false });
    client.destroy();
  });

  it('keeps the attributes when such a client edits elsewhere', async () => {
    vi.useFakeTimers();
    const doc = await assignedDocument();
    const { copy, client } = await reopen(doc, old);
    const { state } = client.view;
    client.view.dispatch(state.tr.insertText('!', textPos(state, 'Intro') + 5));

    expect(JSON.stringify(body(copy))).toContain('Intro!');
    expect(findItemInLoroJson(body(copy), 'did:ad:task1')?.text).toBe(
      'Call the plumber',
    );
    client.destroy();
  });

  it('keeps the attributes when such a client types in the item', async () => {
    vi.useFakeTimers();
    const doc = await assignedDocument();
    const { copy, client } = await reopen(doc, old);
    const { state } = client.view;
    client.view.dispatch(
      state.tr.insertText(' today', textPos(state, 'Call the plumber') + 16),
    );

    expect(findItemInLoroJson(body(copy), 'did:ad:task1')?.text).toBe(
      'Call the plumber today',
    );
    client.destroy();
  });

  // A known limit (planning/tasks.md): loro-prosemirror writes a node's
  // attributes as its schema has them when it changes them, so an outdated
  // client that checks the assigned item drops the link. The task stays (My
  // tasks, the notification); the item no longer shows its chip.
  it('loses the link when such a client checks the item', async () => {
    vi.useFakeTimers();
    const doc = await assignedDocument();
    const { copy, client } = await reopen(doc, old);
    const { state } = client.view;
    const item = textPos(state, 'Call the plumber') - 2;
    client.view.dispatch(
      state.tr.setNodeMarkup(item, undefined, { checked: true }),
    );

    expect(findItemInLoroJson(body(copy), 'did:ad:task1')).toBeUndefined();
    client.destroy();
  });
});
