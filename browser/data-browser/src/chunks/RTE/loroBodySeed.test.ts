import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { LoroDoc, type LoroMap } from 'loro-crdt';
import { LoroSyncPlugin, type LoroDocType } from 'loro-prosemirror';
import type { Store } from '@tomic/react';
import { getCollaborativeEditorSchema } from '@tomic/resource-ui/chunks/RTE/getCollaborativeEditorSchema';
import { buildBodySeed } from './loroBodySeed';
import {
  initEmptyLoroBody,
  LoroWriteGuard,
  LoroWriteRight,
} from './loroWriteGuard';

// The app aliases Loro to its web build; these DOM-free tests use Node WASM.
vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      content: 'text*',
      group: 'block',
      attrs: { textAlign: { default: null }, indent: { default: 0 } },
    },
    text: { group: 'inline' },
  },
});

/** An editor on `doc` set up as `CollaborativeEditor` does, after `init`. */
async function open(
  doc: LoroDocType,
  right: LoroWriteRight,
  editorSchema: Schema = schema,
) {
  const sync = LoroSyncPlugin({ doc });
  const view = {
    state: EditorState.create({
      schema: editorSchema,
      plugins: [LoroWriteGuard(right), sync],
    }),
    isDestroyed: false,
    dispatch(transaction: Transaction) {
      this.state = this.state.applyTransaction(transaction).state;
    },
  };
  const asView = view as unknown as EditorView;
  const lifecycles = [sync, ...view.state.plugins]
    .filter((plugin, i, all) => all.indexOf(plugin) === i)
    .map(plugin => plugin.spec.view?.(asView));
  await vi.runOnlyPendingTimersAsync();

  return {
    view,
    asView,
    type(text: string) {
      view.dispatch(
        view.state.tr.insertText(text, view.state.doc.content.size - 1),
      );
    },
    close: () => {
      view.isDestroyed = true;
      lifecycles.forEach(lifecycle => lifecycle?.destroy?.());
    },
  };
}

const allowed = () => {
  const right = new LoroWriteRight();
  right.set(true);

  return right;
};

const newDoc = () => new LoroDoc() as unknown as LoroDocType;

function exchange(a: LoroDocType, b: LoroDocType) {
  const fromA = a.export({ mode: 'update' });
  const fromB = b.export({ mode: 'update' });
  a.import(fromB);
  b.import(fromA);
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the first body of an empty page (#3416)', () => {
  it('keeps what two writers type when both opened it empty', async () => {
    vi.useFakeTimers();
    const aliceDoc = newDoc();
    const bobDoc = newDoc();
    const alice = await open(aliceDoc, allowed());
    const bob = await open(bobDoc, allowed());

    try {
      alice.type('Alice was here');
      bob.type('Bob too');

      exchange(aliceDoc, bobDoc);
      await vi.runOnlyPendingTimersAsync();

      for (const editor of [alice, bob]) {
        const text = editor.view.state.doc.textContent;
        expect(text).toContain('Alice was here');
        expect(text).toContain('Bob too');
      }

      expect(aliceDoc.getMap('doc').toJSON()).toEqual(
        bobDoc.getMap('doc').toJSON(),
      );
    } finally {
      alice.close();
      bob.close();
    }
  });

  it('keeps both texts when the right to write arrives late on one side', async () => {
    vi.useFakeTimers();
    const aliceDoc = newDoc();
    const bobDoc = newDoc();
    const bobRight = new LoroWriteRight();
    const alice = await open(aliceDoc, allowed());
    const bob = await open(bobDoc, bobRight);

    try {
      bobRight.set(true);
      expect(initEmptyLoroBody(bob.asView)).toBe(true);

      alice.type('Alice was here');
      bob.type('Bob too');

      exchange(aliceDoc, bobDoc);
      await vi.runOnlyPendingTimersAsync();

      for (const editor of [alice, bob]) {
        const text = editor.view.state.doc.textContent;
        expect(text).toContain('Alice was here');
        expect(text).toContain('Bob too');
      }
    } finally {
      alice.close();
      bob.close();
    }
  });

  it('leaves a body that exists alone', async () => {
    vi.useFakeTimers();
    const writerDoc = newDoc();
    const writer = await open(writerDoc, allowed());
    writer.type('Already here');
    writer.close();

    const doc = newDoc();
    doc.import(writerDoc.export({ mode: 'update' }));
    const before = doc.oplogVersion().toJSON();
    const children = ((doc.getMap('doc') as LoroMap).get('children') as LoroMap)
      .id;
    const editor = await open(doc, allowed());

    try {
      expect(editor.view.state.doc.textContent).toBe('Already here');
      expect(doc.oplogVersion().toJSON()).toEqual(before);
      expect(
        ((doc.getMap('doc') as LoroMap).get('children') as LoroMap).id,
      ).toBe(children);
      expect(initEmptyLoroBody(editor.asView)).toBe(false);
    } finally {
      editor.close();
    }
  });

  it('writes no operations of its own for the empty body', async () => {
    vi.useFakeTimers();
    const doc = newDoc();
    const editor = await open(doc, allowed());

    try {
      expect(doc.getMap('doc').toJSON()).toEqual({
        nodeName: 'doc',
        attributes: {},
        children: [
          { nodeName: 'paragraph', attributes: { indent: 0 }, children: [] },
        ],
      });
      // Only the seed: nothing of this device's own peer.
      expect(doc.oplogVersion().toJSON().has(doc.peerIdStr)).toBe(false);
    } finally {
      editor.close();
    }
  });

  it('seeds the body of the app editor, and writes nothing over it', async () => {
    vi.useFakeTimers();
    const { schema: appSchema } = getCollaborativeEditorSchema({} as Store);
    const aliceDoc = newDoc();
    const bobDoc = newDoc();
    const alice = await open(aliceDoc, allowed(), appSchema);
    const bob = await open(bobDoc, allowed(), appSchema);

    try {
      for (const doc of [aliceDoc, bobDoc])
        expect(doc.oplogVersion().toJSON().has(doc.peerIdStr)).toBe(false);

      alice.type('Alice was here');
      bob.type('Bob too');
      exchange(aliceDoc, bobDoc);
      await vi.runOnlyPendingTimersAsync();

      expect(alice.view.state.doc.textContent).toContain('Bob too');
      expect(bob.view.state.doc.textContent).toContain('Alice was here');
    } finally {
      alice.close();
      bob.close();
    }
  });

  // The seed is permanent: a device that seeds another body makes its own
  // containers again. Change this only together with `CONTEXT`.
  it('keeps the seed as it is', () => {
    const doc = newDoc();
    doc.import(buildBodySeed(schema.topNodeType.createAndFill()!)!);
    const children = (doc.getMap('doc') as LoroMap).get('children') as LoroMap;

    expect(children.id).toMatchInlineSnapshot(`"cid:2@2316434651:List"`);
  });
});
