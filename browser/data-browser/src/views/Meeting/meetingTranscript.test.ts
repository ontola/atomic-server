import { expect, it, vi } from 'vitest';
import { LoroDoc } from 'loro-crdt';
import {
  addChatLogEntry,
  dataBrowser,
  listChatLogEntries,
  type NewChatLogEntry,
  type Resource,
  type Store,
} from '@tomic/react';
import { readTranscript, TranscriptWriter } from './meetingTranscript';
import { minutesContent } from './minutesContent';

vi.mock('loro-crdt', () => import('loro-crdt/nodejs'));

function page(subject: string, doc = new LoroDoc()) {
  // The entries each save sent, so a test can see what a commit held.
  const saved: number[] = [];

  return {
    subject,
    doc,
    saved,
    error: undefined,
    save: vi.fn(async () => {
      saved.push(listChatLogEntries(doc).length);
    }),
    addChatLogEntry: (entry: NewChatLogEntry) =>
      addChatLogEntry(doc, {
        ...entry,
        a: 'https://example.com/agents/author',
        c: entry.c!,
      }),
    listChatLogEntries: () => listChatLogEntries(doc),
  };
}

function fakeStore(existing: Record<string, ReturnType<typeof page>> = {}) {
  const created: ReturnType<typeof page>[] = [];
  const store = {
    getResource: vi.fn(async (subject: string) => existing[subject]),
    newResource: vi.fn(async (options: { parent: string; isA: string }) => {
      const resource = page(`did:ad:new${created.length}`);
      created.push(resource);
      expect(options).toEqual({
        parent: 'did:ad:meeting',
        isA: dataBrowser.classes.meetingTranscript,
      });

      return resource;
    }),
    notifyResourceManuallyCreated: vi.fn(),
    notifyResourceUpdated: vi.fn(),
  };

  return { store: store as unknown as Store, raw: store, created };
}

it('keeps transcript lines in their own child resource, never the meeting', async () => {
  const { store, raw, created } = fakeStore();
  const writer = new TranscriptWriter(store, 'did:ad:meeting', () => []);
  await writer.append('microphone', 3100, 'later');
  await writer.append('shared', 2000, 'first');
  await writer.save();
  await writer.save();

  expect(raw.newResource).toHaveBeenCalledTimes(1);
  // The genesis commit is kept after a destroy, so it must hold no line.
  expect(created[0].saved).toEqual([0, 2, 2]);
  expect(raw.notifyResourceManuallyCreated).toHaveBeenCalledTimes(1);

  const peer = new LoroDoc();
  peer.import(created[0].doc.export({ mode: 'update' }));
  addChatLogEntry(peer, { a: 'other', t: 'unrelated', c: 2200 });
  addChatLogEntry(peer, {
    a: 'other',
    t: 'unknown source',
    c: 2300,
    k: 'transcript',
  });
  // Entry keys start with the capture time, so lines read in that order.
  expect(
    readTranscript(page('did:ad:peer', peer) as unknown as Resource),
  ).toEqual([
    expect.objectContaining({ source: 'shared', at: 2000, text: 'first' }),
    expect.objectContaining({
      source: 'microphone',
      recorder: 'atomic:agent:author',
      at: 3100,
      text: 'later',
    }),
  ]);
});

it('appends to the oldest existing transcript and skips one that was deleted', async () => {
  const kept = page('did:ad:kept');
  const newer = page('did:ad:newer');
  const deleted = { ...page('did:ad:gone'), error: new Error('Not found') };
  const { store, raw } = fakeStore({
    'did:ad:kept': kept,
    'did:ad:gone': deleted as unknown as ReturnType<typeof page>,
    'did:ad:newer': newer,
  });
  const writer = new TranscriptWriter(store, 'did:ad:meeting', () => [
    'did:ad:gone',
    'did:ad:kept',
    'did:ad:newer',
  ]);
  await writer.append('microphone', 1, 'hello');
  await writer.save();
  expect(raw.newResource).not.toHaveBeenCalled();
  expect(kept.listChatLogEntries()).toHaveLength(1);
  expect(kept.save).toHaveBeenCalledTimes(1);
  expect(newer.listChatLogEntries()).toHaveLength(0);
  expect(raw.notifyResourceManuallyCreated).not.toHaveBeenCalled();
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
