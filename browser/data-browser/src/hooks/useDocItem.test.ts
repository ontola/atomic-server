import { describe, expect, it, vi } from 'vitest';
import { LoroDoc, LoroList, LoroMap } from 'loro-crdt';
import { docItemReader } from './useDocItem';

// The app aliases Loro to its web build; these tests use Node WASM.
vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

/** A body with one assigned item, as loro-prosemirror stores it. */
function documentWithItem(task: string) {
  const doc = new LoroDoc();
  const root = doc.getMap('doc');
  root.set('nodeName', 'doc');
  const children = root.setContainer('children', new LoroList());
  const item = children.insertContainer(0, new LoroMap());
  item.set('nodeName', 'taskItem');
  const attrs = item.setContainer('attributes', new LoroMap());
  attrs.set('task', task);
  attrs.set('checked', false);
  const lines = item.setContainer('children', new LoroList());
  const paragraph = lines.insertContainer(0, new LoroMap());
  paragraph.set('nodeName', 'paragraph');
  paragraph.setContainer('children', new LoroList()).insert(0, 'Call');
  doc.commit();

  return { doc, attrs };
}

describe('docItemReader', () => {
  it('reads the body again only when the document changed', () => {
    const { doc, attrs } = documentWithItem('did:ad:t1');
    const getMap = vi.spyOn(doc, 'getMap');
    const read = docItemReader('did:ad:t1');

    expect(JSON.parse(read(doc))).toEqual({ text: 'Call', checked: false });
    expect(read(doc)).toBe(read(doc));
    expect(getMap).toHaveBeenCalledTimes(1);

    attrs.set('checked', true);
    doc.commit();
    expect(JSON.parse(read(doc))).toEqual({ text: 'Call', checked: true });
    expect(getMap).toHaveBeenCalledTimes(2);
  });

  it('finds nothing without a body', () => {
    expect(JSON.parse(docItemReader('did:ad:t1')())).toEqual({
      text: '',
      checked: false,
    });
  });
});
