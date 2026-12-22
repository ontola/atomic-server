/**
 * `undoSpanIn`: the changes that take back one span of a document's history
 * and leave what was changed after it, for every kind of value a resource
 * holds: the properties map, lists (edited in place and replaced), text, and
 * the rich-text tree of a document.
 */
import { describe, expect, it } from 'vitest';
import {
  LoroDoc,
  LoroList,
  LoroMap,
  LoroText,
  type Frontiers,
} from 'loro-crdt';
import { undoSpanIn, type Span } from './undo-span.js';

let peers = 1;

function newDoc(from?: LoroDoc): LoroDoc {
  const doc = new LoroDoc();
  doc.setPeerId(peers++);
  if (from) doc.import(from.export({ mode: 'snapshot' }));

  return doc;
}

/** Changes made elsewhere (a script, another device) and merged into `doc`. */
function elsewhere(doc: LoroDoc, change: (copy: LoroDoc) => void): Span {
  doc.commit();
  const before: Frontiers = doc.frontiers();
  const copy = newDoc(doc);
  change(copy);
  copy.commit();
  doc.import(copy.export({ mode: 'update' }));

  return { before, after: doc.frontiers() };
}

function undo(doc: LoroDoc, span: Span): void {
  doc.commit();
  undoSpanIn(doc, span);
  doc.commit();
}

const props = (doc: LoroDoc) => doc.getMap('properties');

describe('undoSpanIn, properties', () => {
  function folder() {
    const doc = newDoc();
    props(doc).set('name', 'Budget');
    props(doc).set('description', 'first');
    doc.getMap('datatypes').set('description', 'markdown');
    doc.commit();

    return doc;
  }

  const script = (doc: LoroDoc) =>
    elsewhere(doc, copy => {
      props(copy).set('name', 'Budget 2027');
      props(copy).set('icon', 'coin');
      copy.getMap('datatypes').set('icon', 'string');
    });

  it('takes back what the span set and added, and leaves another property set later', () => {
    const doc = folder();
    const span = script(doc);
    props(doc).set('description', 'by the person');

    undo(doc, span);
    expect(doc.toJSON()).toEqual({
      properties: { name: 'Budget', description: 'by the person' },
      datatypes: { description: 'markdown' },
    });
  });

  it('a property set again later keeps the later value, with its datatype tag', () => {
    const doc = folder();
    // Many keys, so the inverse has changes that are newer than the one below.
    const span = elsewhere(doc, copy => {
      props(copy).set('name', 'Budget 2027');
      for (const key of ['a', 'b', 'c', 'd', 'e']) props(copy).set(key, 1);
      props(copy).set('description', 'plain');
      copy.getMap('datatypes').delete('description');
    });
    props(doc).set('name', 'Budget 2028');
    props(doc).set('description', 'plain, edited');

    undo(doc, span);
    expect(doc.toJSON()).toEqual({
      properties: { name: 'Budget 2028', description: 'plain, edited' },
      datatypes: {},
    });
  });

  it('leaves a change that arrived from another device after the span', () => {
    const doc = folder();
    const span = script(doc);
    elsewhere(doc, copy => props(copy).set('description', 'from the phone'));

    undo(doc, span);
    expect(props(doc).toJSON()).toEqual({
      name: 'Budget',
      description: 'from the phone',
    });
  });

  it('writes nothing when all of the span was changed again', () => {
    const doc = folder();
    const span = elsewhere(doc, copy => props(copy).set('name', 'Budget 2027'));
    props(doc).set('name', 'Budget 2028');
    doc.commit();
    const version = doc.version().toJSON();

    undo(doc, span);
    expect(props(doc).get('name')).toBe('Budget 2028');
    expect(doc.version().toJSON()).toEqual(version);
  });

  it('two spans are undone newest first, around an edit between them', () => {
    const doc = folder();
    const first = elsewhere(doc, copy => {
      props(copy).set('name', 'One');
      props(copy).set('description', 'one');
    });
    props(doc).set('description', 'by the person');
    const second = elsewhere(doc, copy => {
      props(copy).set('name', 'Two');
      props(copy).set('description', 'two');
    });

    undo(doc, second);
    expect(props(doc).toJSON()).toEqual({
      name: 'One',
      description: 'by the person',
    });
    undo(doc, first);
    expect(props(doc).toJSON()).toEqual({
      name: 'Budget',
      description: 'by the person',
    });
  });
});

describe('undoSpanIn, lists', () => {
  function tagged() {
    const doc = newDoc();
    const tags = props(doc).setContainer('tags', new LoroList());
    tags.push('x');
    doc.commit();

    return doc;
  }

  const tags = (doc: LoroDoc) => props(doc).get('tags') as LoroList;

  it('an item the span added goes; one added later stays', () => {
    const doc = tagged();
    const span = elsewhere(doc, copy => {
      tags(copy).insert(0, 'script');
      tags(copy).delete(1, 1);
    });
    tags(doc).push('person');

    undo(doc, span);
    expect(tags(doc).toJSON()).toEqual(['x', 'person']);
  });

  it('a list the span replaced comes back when nobody touched the new one', () => {
    const doc = tagged();
    // As the shell's `set` writes an array: a new list in the property.
    const span = elsewhere(doc, copy => {
      props(copy).setContainer('tags', new LoroList()).push('script');
    });
    props(doc).set('name', 'later');

    undo(doc, span);
    expect(props(doc).toJSON()).toEqual({ tags: ['x'], name: 'later' });
  });

  it('a list the span replaced stays when someone changed the new one', () => {
    const doc = tagged();
    const span = elsewhere(doc, copy => {
      props(copy).setContainer('tags', new LoroList()).push('script');
    });
    tags(doc).push('person');

    undo(doc, span);
    expect(tags(doc).toJSON()).toEqual(['script', 'person']);
  });
});

/** A document as the rich-text editor stores it: nodes with children. */
function paragraph(children: LoroList, at: number, text: string): LoroText {
  const node = children.insertContainer(at, new LoroMap());
  node.set('nodeName', 'paragraph');
  const body = node
    .setContainer('children', new LoroList())
    .insertContainer(0, new LoroText());
  body.insert(0, text);

  return body;
}

const paragraphs = (doc: LoroDoc) =>
  doc.getMap('doc').get('children') as LoroList;

const textOf = (doc: LoroDoc, at: number) =>
  ((paragraphs(doc).get(at) as LoroMap).get('children') as LoroList).get(
    0,
  ) as LoroText;

const lines = (doc: LoroDoc) =>
  (paragraphs(doc).toJSON() as Array<{ children: string[] }>).map(
    p => p.children[0],
  );

describe('undoSpanIn, a rich-text document', () => {
  function page() {
    const doc = newDoc();
    const root = doc.getMap('doc');
    root.set('nodeName', 'doc');
    const children = root.setContainer('children', new LoroList());
    paragraph(children, 0, 'Hello world.');
    paragraph(children, 1, 'Second paragraph.');
    doc.commit();

    return doc;
  }

  const assistant = (doc: LoroDoc) =>
    elsewhere(doc, copy => {
      const first = textOf(copy, 0);
      first.delete(6, 5);
      first.insert(6, 'assistant');
      first.mark({ start: 0, end: 5 }, 'bold', true);
      paragraph(paragraphs(copy), 2, 'Added by the assistant.');
    });

  it('typing elsewhere stays; the edited paragraph and the added one are as before', () => {
    const doc = page();
    const span = assistant(doc);
    expect(lines(doc)).toEqual([
      'Hello assistant.',
      'Second paragraph.',
      'Added by the assistant.',
    ]);
    textOf(doc, 1).insert(0, 'Typed later. ');
    paragraph(paragraphs(doc), 3, 'A new one by the person.');

    undo(doc, span);
    expect(lines(doc)).toEqual([
      'Hello world.',
      'Typed later. Second paragraph.',
      'A new one by the person.',
    ]);
    expect(textOf(doc, 0).toDelta()).toEqual([{ insert: 'Hello world.' }]);
  });

  it('typing in the paragraph the span edited stays, around the words that come back', () => {
    const doc = page();
    const span = assistant(doc);
    textOf(doc, 0).insert(0, 'Note: ');
    textOf(doc, 0).insert(textOf(doc, 0).length, ' More.');

    undo(doc, span);
    expect(lines(doc)[0]).toBe('Note: Hello world. More.');
  });

  it('a paragraph the span added stays when someone typed in it', () => {
    const doc = page();
    const span = assistant(doc);
    textOf(doc, 2).insert(0, 'Kept: ');

    undo(doc, span);
    expect(lines(doc)).toEqual([
      'Hello world.',
      'Second paragraph.',
      'Kept: Added by the assistant.',
    ]);
  });

  it('typing from another device after the span stays', () => {
    const doc = page();
    const span = assistant(doc);
    elsewhere(doc, copy => textOf(copy, 1).insert(0, 'From the phone. '));

    undo(doc, span);
    expect(lines(doc)).toEqual([
      'Hello world.',
      'From the phone. Second paragraph.',
    ]);
  });
});
