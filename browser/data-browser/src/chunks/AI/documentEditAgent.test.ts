// @vitest-environment jsdom
// @wc-ignore-file
/**
 * `edit_document_resource` saves its edit at once and hands the review an
 * undo that takes back that edit only: what the person typed in the document
 * after it stays.
 */
import { expect, it, vi } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import type { JSONContent } from '@tiptap/core';
import '../../components/CustomViewProvider';
import {
  core,
  createResourceFromCompact,
  server,
  type NativeChannel,
  type Resource,
} from '@tomic/react';
import { readDocumentV2TiptapJson } from '@tomic/resource-ui/chunks/RTE/readDocumentV2TiptapJson';
import { applyPatchedJsonToLoroDocCollaborative } from '@chunks/RTE/applyPatchedJsonToLoroDocCollaborative';
import { runDocumentEdit } from './documentEditAgent';
import { createEmbedStore } from '../../embed/embedStore';

// Node's test fetch cannot load the browser WASM URL; use the Node build.
vi.mock('loro-crdt/web', () => import('loro-crdt/nodejs'));

/** Runs once, when the next write to a document starts: before the write. */
const whileEditorStarts: { run?: () => void } = {};

vi.mock('@chunks/RTE/collaborativeDocumentEditorRegistry', () => ({
  // No document is open in an editor here, so each write starts its own.
  getRegisteredCollaborativeDocumentEditor: () => {
    const run = whileEditorStarts.run;
    whileEditorStarts.run = undefined;
    run?.();

    return undefined;
  },
}));

const AGENT = 'atomic:agent:pZyZYvKoOcwczHXJoYvYctgrHXn2pZ7qfeWMyoUfQ_8';
const DRIVE = 'atomic:50cViRzEn58gVUYWYypS4CRIFwx4AvFVtNjxLMCc5tg4p0DLZmnD2YV';
const driveJsonAd = JSON.stringify({
  '@id': DRIVE,
  [core.properties.isA]: [server.classes.drive],
  [core.properties.name]: 'Drive',
});

/** The app's side with a signing key: enough for the page to mint and save. */
const channel: NativeChannel = {
  async call(method, args) {
    switch (method) {
      case 'init':
        return true;
      case 'agent':
        return AGENT;
      case 'publicKey':
        return Buffer.alloc(32, 7).toString('base64');
      case 'signBytes':
      case 'sign':
        return Buffer.from(Array.from({ length: 64 }, (_, i) => 251 - i))
          .toString('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/, '');
      case 'getResourcesWithSnapshots':
        return (args[0] as string[]).map(s => ({
          jsonAd: s === DRIVE ? driveJsonAd : null,
          snapshot: null,
        }));
      case 'query':
        return { subjects: [], resources: [], count: 0 };
      case 'outboxEntries':
        return [];
      default:
        return null;
    }
  },
};

const body = (...paragraphs: string[]): JSONContent => ({
  type: 'doc',
  content: paragraphs.map(text => ({
    type: 'paragraph',
    content: [{ type: 'text', text }],
  })),
});

/** The edit model: answers with one JSON Patch. */
const patchModel = (patch: unknown[]) =>
  new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ patch }) }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });

async function documentWith(...paragraphs: string[]) {
  const { store } = await createEmbedStore(channel);
  await store.getResource(DRIVE);
  const { subject } = await createResourceFromCompact(store, DRIVE, {
    '@class': 'document-v2',
    '@parent': DRIVE,
  });
  const resource = await store.getResource(subject);
  const write = (...next: string[]) =>
    applyPatchedJsonToLoroDocCollaborative({
      store,
      loroDoc: resource.getLoroDoc()!,
      subject,
      patchedJson: body(...next),
    });

  const read = (of: Resource = resource) => {
    const result = readDocumentV2TiptapJson(of, store);

    if (!result.ok) throw new Error(result.error);

    return (result.docJson.content ?? []).map(
      paragraph => paragraph.content?.map(node => node.text).join('') ?? '',
    );
  };

  await write(...paragraphs);
  await resource.save();

  return { store, subject, resource, write, read };
}

it('saves the edit, and Undo takes back that edit and keeps what was typed after it', async () => {
  const { store, subject, resource, write, read } = await documentWith(
    'First paragraph.',
    'Second paragraph.',
  );
  const save = vi.spyOn(resource, 'save');
  const edits: Array<{ before: Resource; undo: () => Promise<void> }> = [];

  const result = await runDocumentEdit(
    store,
    () =>
      patchModel([
        {
          op: 'replace',
          path: '/content/0/content/0/text',
          value: 'First paragraph, by the assistant.',
        },
        {
          op: 'add',
          path: '/content/2',
          value: body('Added by the assistant.').content![0],
        },
      ]),
    { id: 'x', provider: 'x' } as never,
    subject,
    'I rewrite the first paragraph and add a third.',
    '<edit>First paragraph, by the assistant.</edit>',
    (before, undo) => edits.push({ before, undo }),
  );

  expect(result).toContain('successful');
  expect(read()).toEqual([
    'First paragraph, by the assistant.',
    'Second paragraph.',
    'Added by the assistant.',
  ]);
  // Saved without anyone accepting it, and the review has the state before.
  expect(save).toHaveBeenCalledTimes(1);
  expect(edits).toHaveLength(1);
  expect(read(edits[0].before)).toEqual([
    'First paragraph.',
    'Second paragraph.',
  ]);

  // The person types in another paragraph and adds one.
  await write(
    'First paragraph, by the assistant.',
    'Second paragraph. Typed later.',
    'Added by the assistant.',
    'A new one by the person.',
  );
  await edits[0].undo();

  expect(read()).toEqual([
    'First paragraph.',
    'Second paragraph. Typed later.',
    'A new one by the person.',
  ]);
  expect(save).toHaveBeenCalledTimes(2);
});

it('keeps what the person changed while the edit was being written', async () => {
  const { store, subject, resource, read } = await documentWith('First.');
  const edits: Array<{ undo: () => Promise<void> }> = [];

  // The edit is on its way to the document; the person renames it meanwhile.
  whileEditorStarts.run = () => {
    resource.set(core.properties.name, 'Renamed meanwhile');
  };

  const result = await runDocumentEdit(
    store,
    () =>
      patchModel([
        {
          op: 'replace',
          path: '/content/0/content/0/text',
          value: 'First, by the assistant.',
        },
      ]),
    { id: 'x', provider: 'x' } as never,
    subject,
    'I rewrite the paragraph.',
    '<edit>First, by the assistant.</edit>',
    (_before, undo) => edits.push({ undo }),
  );

  expect(result).toContain('successful');
  expect(whileEditorStarts.run).toBeUndefined();
  await edits[0].undo();

  expect(read()).toEqual(['First.']);
  expect(resource.get(core.properties.name)).toBe('Renamed meanwhile');
});

it('reports nothing when the edit changes nothing', async () => {
  const { store, subject, read } = await documentWith('Only paragraph.');
  const onEdited = vi.fn();

  const result = await runDocumentEdit(
    store,
    () =>
      patchModel([
        {
          op: 'replace',
          path: '/content/0/content/0/text',
          value: 'Only paragraph.',
        },
      ]),
    { id: 'x', provider: 'x' } as never,
    subject,
    'I keep it.',
    '<edit>Only paragraph.</edit>',
    onEdited,
  );

  expect(result).toContain('nothing was changed');
  expect(onEdited).not.toHaveBeenCalled();
  expect(read()).toEqual(['Only paragraph.']);
});
