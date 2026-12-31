import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { LoroMap } from 'loro-crdt';
import { loroSyncPluginKey } from 'loro-prosemirror';
import { emptyBodySeed, hasNoBody, seedEmptyBody } from './loroBodySeed';

/**
 * Keeps the editor from writing to the document's Loro body while the agent
 * may not write (#3405).
 *
 * `LoroSyncPlugin` copies every change of the ProseMirror doc into Loro. On
 * the first open of a page whose body is still empty, that includes the empty
 * paragraph its `init` puts in: a local Loro change, which the store queues as
 * a commit. For someone who may only read, the server refuses that commit.
 * Each copy runs in a transaction the plugin appends with a `doc-changed`
 * meta; filtering that transaction keeps Loro as it is, while the view still
 * shows what Loro holds, including what others write later.
 *
 * For a writer it also keeps that first copy from making the body: two devices
 * that each make one hide each other's (#3416). It puts in the seed of
 * `loroBodySeed.ts` instead, right after this transaction; its import shows
 * the same empty body, and what is typed next goes on it.
 */
export function LoroWriteGuard(right: LoroWriteRight): Plugin {
  return new Plugin({
    key: new PluginKey('loroWriteGuard'),
    filterTransaction: (tr, state) => {
      if (tr.getMeta(loroSyncPluginKey)?.type !== 'doc-changed') return true;
      if (!right.allowed) return false;

      const sync = loroSyncPluginKey.getState(state);

      if (!sync || sync.containerId || !hasNoBody(sync.doc)) return true;
      // A schema without an empty body to seed writes as it always did.
      if (!emptyBodySeed(state.schema)) return true;

      // Not during this dispatch: the import makes the sync plugin dispatch.
      queueMicrotask(() => {
        if (right.allowed) seedEmptyBody(sync.doc, state.schema);
      });

      return false;
    },
  });
}

/** Whether the guard lets the editor write. The editor is built once and the
 *  right to write arrives later, so the editor holds this object, not a React
 *  ref. */
export class LoroWriteRight {
  allowed = false;

  set(allowed: boolean): void {
    this.allowed = allowed;
  }
}

/**
 * Sets up the Loro body the guard held back, once the agent may write: the
 * seed of an empty body (#3416). Returns whether it wrote. Does nothing when
 * the body already exists, for instance because someone else wrote it
 * meanwhile.
 */
export function initEmptyLoroBody(view: EditorView): boolean {
  if (view.isDestroyed) return false;

  const state = loroSyncPluginKey.getState(view.state);

  if (!state) return false;

  if (!state.containerId) return seedEmptyBody(state.doc, view.state.schema);

  // A body in a container of its own (unused in the app) is not seeded.
  const body = state.doc.getContainerById(state.containerId) as
    | LoroMap
    | undefined;

  if (!body || body.get('nodeName') !== undefined) return false;

  view.dispatch(
    view.state.tr.setMeta(loroSyncPluginKey, {
      type: 'doc-changed',
      transactions: [],
      oldEditorState: view.state,
    }),
  );

  return true;
}
