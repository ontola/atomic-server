import { recreateTransform } from '@fellow/prosemirror-recreate-transform';
import { Editor, Extension } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import type { Store } from '@tomic/react';
import {
  LoroSyncPlugin,
  LoroUndoPlugin,
  type LoroDocType,
} from 'loro-prosemirror';
import type { LoroDoc } from 'loro-crdt';
import { getCollaborativeEditorSchema } from '@tomic/resource-ui/chunks/RTE/getCollaborativeEditorSchema';
import { getRegisteredCollaborativeDocumentEditor } from './collaborativeDocumentEditorRegistry';
import { seedEmptyBody } from './loroBodySeed';

const RECREATE_OPTIONS = {
  complexSteps: true,
  simplifyDiff: true,
  wordDiffs: false,
} as const;

function dispatchRecreateTransform(editor: Editor, newDoc: Node): void {
  const transform = recreateTransform(
    editor.state.doc,
    newDoc,
    RECREATE_OPTIONS,
  );

  const tr = editor.state.tr;

  for (let i = 0; i < transform.steps.length; i++) {
    tr.step(transform.steps[i]);
  }

  editor.view.dispatch(tr);
}

function waitForEditorInitialized(editor: Editor): Promise<void> {
  if (editor.isInitialized) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const onDestroy = () => {
      reject(new Error('Editor was destroyed before it finished initializing'));
    };

    editor.once('create', () => {
      editor.off('destroy', onDestroy);
      resolve();
    });
    editor.once('destroy', onDestroy);
  });
}

/**
 * Applies a patched Tiptap JSON document to the shared LoroDoc by diffing the
 * current ProseMirror document against the target and dispatching through the
 * LoroSyncPlugin, instead of clearing and bulk-importing JSON.
 *
 * Uses the live editor when this resource is open; otherwise creates a
 * short-lived headless editor with the same collaboration extensions + schema
 * as {@link getCollaborativeEditorSchema}.
 *
 * `beforeWrite` runs right before the document is written, with nothing
 * awaited between the two. A caller that wants the span of this write takes
 * the document's version there: the headless editor takes a moment to start,
 * and what is typed in that moment is not part of the write.
 */
export async function applyPatchedJsonToLoroDocCollaborative(options: {
  store: Store;
  loroDoc: LoroDoc;
  subject: string;
  patchedJson: JSONContent;
  beforeWrite?: () => void;
}): Promise<void> {
  const { store, loroDoc, subject, patchedJson, beforeWrite } = options;
  const live = getRegisteredCollaborativeDocumentEditor(subject);

  if (live) {
    // The open editor drops its writes to Loro while the person may not edit
    // (`LoroWriteGuard`), so a change made through it would show on screen
    // and be in no document. Say so instead.
    if (!live.isEditable) {
      throw new Error('You cannot edit this document.');
    }

    const newDoc = live.schema.nodeFromJSON(patchedJson);
    beforeWrite?.();
    dispatchRecreateTransform(live, newDoc);

    return;
  }

  const { schema, extensions } = getCollaborativeEditorSchema(store);
  const newDoc = schema.nodeFromJSON(patchedJson);
  // A page nobody wrote yet gets the same first body as in an open editor,
  // so this write and one made elsewhere land in one body (#3416).
  seedEmptyBody(loroDoc, schema);

  const editor = new Editor({
    extensions: [
      ...extensions,
      Extension.create({
        name: 'loroSync',
        addProseMirrorPlugins() {
          return [
            LoroSyncPlugin({ doc: loroDoc as LoroDocType }),
            LoroUndoPlugin({ doc: loroDoc as LoroDocType }),
          ];
        },
      }),
    ],
    enableContentCheck: false,
    injectCSS: false,
    editorProps: {
      attributes: {
        'aria-hidden': 'true',
      },
    },
  });

  try {
    await waitForEditorInitialized(editor);
    beforeWrite?.();
    dispatchRecreateTransform(editor, newDoc);
  } finally {
    editor.destroy();
  }
}
