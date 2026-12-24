// @wc-ignore-file
import { core, dataBrowser, type Resource, type Store } from '@tomic/react';
import { describe, expect, it, vi } from 'vitest';
import { upgradeDocument } from './upgradeDocument';

const { dispatch, initialize } = vi.hoisted(() => ({
  dispatch: vi.fn(),
  initialize: vi.fn(),
}));

vi.mock('@tomic/react', async () => ({
  ...(await import('@tomic/lib')),
  enableLoro: async () => {},
}));
vi.mock('@tiptap/markdown', () => ({
  MarkdownManager: class {
    parse(text: string) {
      return { content: [{ type: 'paragraph', text }] };
    }
  },
}));
vi.mock('@tomic/resource-ui/chunks/RTE/getCollaborativeEditorSchema', () => ({
  getCollaborativeEditorSchema: () => ({ extensions: [] }),
}));
vi.mock('@chunks/RTE/applyPatchedJsonToLoroDocCollaborative', () => ({
  applyPatchedJsonToLoroDocCollaborative: async ({
    beforeWrite,
    patchedJson,
  }: {
    beforeWrite: () => void;
    patchedJson: unknown;
  }) => {
    initialize();
    beforeWrite();
    dispatch(patchedJson);
  },
}));

function fixture() {
  dispatch.mockReset();
  initialize.mockReset();
  const doc = {
    subject: 'atomic:doc',
    hasClasses: (c: string) => c === dataBrowser.classes.document,
    props: { elements: ['a', 'b'] },
    get: () => undefined,
    getLoroDoc: () => ({}),
    markDirty: vi.fn(),
    remove: vi.fn(),
    set: vi.fn(),
    save: vi.fn(),
  };
  const paragraph = {
    subject: 'a',
    hasClasses: (c: string) => c === dataBrowser.classes.paragraph,
    props: { parent: doc.subject },
    get: () => 'text',
    isReady: () => true,
    destroy: vi.fn(),
  };
  const store = {
    getResource: vi.fn().mockResolvedValueOnce(paragraph),
  };
  const run = () =>
    upgradeDocument(doc as unknown as Resource, store as unknown as Store);

  return { doc, paragraph, store, run };
}

describe('V1 migration', () => {
  it.each(['interrupted', 'error resource', 'changed list', 'changed text'])(
    'preserves the source on %s',
    async failure => {
      const { doc, paragraph, store, run } = fixture();

      if (failure === 'interrupted') {
        store.getResource.mockRejectedValueOnce(new Error('interrupted'));
      } else if (failure === 'error resource') {
        store.getResource.mockResolvedValueOnce({
          error: new Error('incomplete'),
        });
      } else {
        store.getResource.mockResolvedValueOnce({ ...paragraph, subject: 'b' });
        initialize.mockImplementation(() => {
          if (failure === 'changed list') doc.props.elements.reverse();
          else paragraph.get = () => 'updated';
        });
      }

      await expect(run()).rejects.toThrow();
      expect(dispatch).not.toHaveBeenCalled();
      expect(doc.remove).not.toHaveBeenCalled();
      expect(doc.set).not.toHaveBeenCalled();
      expect(doc.save).not.toHaveBeenCalled();
      expect(paragraph.destroy).not.toHaveBeenCalled();
    },
  );

  it('converts every position before saving and preserves edits during the save', async () => {
    const { doc, paragraph, store, run } = fixture();
    const other = {
      ...paragraph,
      subject: 'b',
      get: () => 'second',
      destroy: vi.fn(),
    };
    store.getResource.mockResolvedValueOnce(other);
    doc.save.mockImplementation(() => {
      paragraph.get = () => 'newer';
    });
    await expect(run()).resolves.toBe(true);
    expect(dispatch).toHaveBeenCalledWith({
      type: 'doc',
      content: [
        { type: 'paragraph', text: 'text' },
        { type: 'paragraph', text: 'second' },
      ],
    });
    expect(doc.remove).toHaveBeenCalledWith(dataBrowser.properties.elements);
    expect(doc.set).toHaveBeenCalledWith(core.properties.isA, [
      dataBrowser.classes.documentV2,
    ]);
    expect(paragraph.destroy).not.toHaveBeenCalled();
    expect(other.destroy).toHaveBeenCalledOnce();
  });
});
