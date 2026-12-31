import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { LoroDoc, type LoroMap } from 'loro-crdt';
import { LoroSyncPlugin, type LoroDocType } from 'loro-prosemirror';
import {
  initEmptyLoroBody,
  LoroWriteGuard,
  LoroWriteRight,
} from './loroWriteGuard';

// The app aliases Loro to its web build; these DOM-free tests use Node WASM.
vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', group: 'block' },
    text: { group: 'inline' },
  },
});

/** An editor on `doc` whose sync plugin has run its `init`. */
async function open(doc: LoroDocType, allowed: boolean | LoroWriteRight) {
  const right =
    allowed instanceof LoroWriteRight ? allowed : new LoroWriteRight();
  if (typeof allowed === 'boolean') right.set(allowed);
  const sync = LoroSyncPlugin({ doc });
  const view = {
    state: EditorState.create({
      schema,
      plugins: [LoroWriteGuard(right), sync],
    }),
    isDestroyed: false,
    dispatch(transaction: Transaction) {
      this.state = this.state.applyTransaction(transaction).state;
    },
  };
  const lifecycle = sync.spec.view!(view as unknown as EditorView);
  await vi.runOnlyPendingTimersAsync();

  return {
    view,
    asView: view as unknown as EditorView,
    close: () => {
      view.isDestroyed = true;
      lifecycle.destroy?.();
    },
  };
}

function localChanges(doc: LoroDocType) {
  let count = 0;
  const unsubscribe = doc.subscribe(event => {
    if (event.by === 'local') count += 1;
  });

  return { count: () => count, unsubscribe };
}

const hasBody = (doc: LoroDocType) =>
  (doc.getMap('doc') as LoroMap).get('nodeName') !== undefined;

afterEach(() => {
  vi.useRealTimers();
});

describe('LoroWriteGuard (#3405)', () => {
  it('opens an empty page for a reader without writing to Loro', async () => {
    vi.useFakeTimers();
    const doc = new LoroDoc() as unknown as LoroDocType;
    const changes = localChanges(doc);
    const editor = await open(doc, false);

    try {
      expect(changes.count()).toBe(0);
      expect(hasBody(doc)).toBe(false);
      expect(doc.oplogVersion().toJSON().size).toBe(0);
      // The editor still renders, read only.
      expect(editor.view.state.doc.childCount).toBe(1);
    } finally {
      changes.unsubscribe();
      editor.close();
    }
  });

  it('shows what a writer adds later, still without writing', async () => {
    vi.useFakeTimers();
    const writerDoc = new LoroDoc() as unknown as LoroDocType;
    const writer = await open(writerDoc, true);
    writer.view.dispatch(writer.view.state.tr.insertText('Hello', 1));

    const readerDoc = new LoroDoc() as unknown as LoroDocType;
    const reader = await open(readerDoc, false);
    const changes = localChanges(readerDoc);

    try {
      readerDoc.import(writerDoc.export({ mode: 'snapshot' }));
      await vi.runOnlyPendingTimersAsync();

      expect(reader.view.state.doc.textContent).toBe('Hello');
      expect(changes.count()).toBe(0);
      expect(readerDoc.oplogVersion().toJSON().has(readerDoc.peerIdStr)).toBe(
        false,
      );
    } finally {
      changes.unsubscribe();
      writer.close();
      reader.close();
    }
  });

  it('gives a writer the empty body on open, as before', async () => {
    vi.useFakeTimers();
    const doc = new LoroDoc() as unknown as LoroDocType;
    const editor = await open(doc, true);

    try {
      expect(hasBody(doc)).toBe(true);
      expect(initEmptyLoroBody(editor.asView)).toBe(false);
    } finally {
      editor.close();
    }
  });

  it('writes the held-back body once the right to write arrives', async () => {
    vi.useFakeTimers();
    const right = new LoroWriteRight();
    const doc = new LoroDoc() as unknown as LoroDocType;
    const editor = await open(doc, right);
    const reference = new LoroDoc() as unknown as LoroDocType;
    const referenceEditor = await open(reference, true);

    try {
      expect(hasBody(doc)).toBe(false);
      right.set(true);

      expect(initEmptyLoroBody(editor.asView)).toBe(true);
      expect(hasBody(doc)).toBe(true);
      expect(doc.getMap('doc').toJSON()).toEqual(
        reference.getMap('doc').toJSON(),
      );
      // Typing goes on the body just written.
      editor.view.dispatch(editor.view.state.tr.insertText('Hi', 1));
      expect(doc.getMap('doc').toJSON()).toMatchObject({
        nodeName: 'doc',
        children: [{ nodeName: 'paragraph', children: ['Hi'] }],
      });
      expect(initEmptyLoroBody(editor.asView)).toBe(false);
    } finally {
      editor.close();
      referenceEditor.close();
    }
  });
});
