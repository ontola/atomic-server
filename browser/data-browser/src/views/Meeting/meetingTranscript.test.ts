import { expect, it, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import {
  addChatLogEntry,
  listChatLogEntries,
  type Resource,
  type NewChatLogEntry,
} from '@tomic/react';
import { getDocumentUndoManager } from '@chunks/RTE/documentUndoSession';
import { appendTranscript, readTranscript } from './meetingTranscript';
import { minutesContent } from './minutesContent';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

it('merges by capture time, syncs entries separately from notes and keeps them out of undo', () => {
  const doc = new LoroDoc();
  const undo = getDocumentUndoManager({ on: () => () => {} }, doc);
  const local = {
    getLoroDoc: () => doc,
    sealPendingEdits: () => doc.commit(),
    addChatLogEntry: (entry: NewChatLogEntry) =>
      addChatLogEntry(doc, {
        ...entry,
        a: 'https://example.com/agents/author',
        c: entry.c!,
      }),
  } as unknown as Resource;
  doc.getText('notes').insert(0, 'agenda');
  appendTranscript(local, 'microphone', 3100, 'later');
  appendTranscript(local, 'shared', 2000, 'first');
  undo.undo();
  expect(doc.getText('notes').toString()).toBe('');
  const peer = new LoroDoc();
  peer.import(doc.export({ mode: 'update' }));
  addChatLogEntry(peer, { a: 'other', t: 'unrelated', c: 2200 });
  addChatLogEntry(peer, {
    a: 'other',
    t: 'unknown source',
    c: 2300,
    k: 'transcript',
  });
  const remote = {
    listChatLogEntries: () => listChatLogEntries(peer),
  } as Resource;
  expect(readTranscript(remote)).toEqual([
    expect.objectContaining({ source: 'shared', at: 2000, text: 'first' }),
    expect.objectContaining({
      source: 'microphone',
      recorder: 'atomic:agent:author',
      at: 3100,
      text: 'later',
    }),
  ]);
});

it('limits generated rich text to headings and lists with literal content', () => {
  const blocks = minutesContent(
    '## Besluiten\n- Eerste\n- Tweede\n\n![x](https://example.com/image)',
  );
  expect(blocks.map(block => block.type)).toEqual([
    'heading',
    'bulletList',
    'paragraph',
  ]);
  expect(blocks[1].content).toHaveLength(2);
  expect(blocks[2].content).toEqual([
    { type: 'text', text: '![x](https://example.com/image)' },
  ]);
});
