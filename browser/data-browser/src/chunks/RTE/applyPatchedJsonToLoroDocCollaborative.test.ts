import { describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import type { Store } from '@tomic/react';
import type { LoroDoc } from 'loro-crdt';
import { applyPatchedJsonToLoroDocCollaborative } from './applyPatchedJsonToLoroDocCollaborative';
import { registerCollaborativeDocumentEditor } from './collaborativeDocumentEditorRegistry';

// The open editor of someone who may not edit drops its writes to Loro
// (`LoroWriteGuard`), so an edit through it must fail loudly instead of
// showing on screen and being in no document (#3405).
describe('applyPatchedJsonToLoroDocCollaborative with an open editor', () => {
  it('refuses when the open editor is not editable', async () => {
    const subject = 'atomic:doc:read-only';
    const editor = {
      isEditable: false,
      isDestroyed: false,
    } as unknown as Editor;
    const unregister = registerCollaborativeDocumentEditor(subject, editor);

    try {
      await expect(
        applyPatchedJsonToLoroDocCollaborative({
          store: {} as Store,
          loroDoc: {} as LoroDoc,
          subject,
          patchedJson: { type: 'doc', content: [] },
        }),
      ).rejects.toThrow('You cannot edit this document.');
    } finally {
      unregister();
    }
  });
});
