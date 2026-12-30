import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { LoroMap } from 'loro-crdt';
import { loroSyncPluginKey } from 'loro-prosemirror';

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
 */
export function LoroWriteGuard(right: LoroWriteRight): Plugin {
  return new Plugin({
    key: new PluginKey('loroWriteGuard'),
    filterTransaction: tr =>
      tr.getMeta(loroSyncPluginKey)?.type !== 'doc-changed' || right.allowed,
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
 * Sets up the Loro body the guard held back, once the agent may write: what
 * `LoroSyncPlugin` would have written at its `init`. Returns whether it wrote.
 * Does nothing when the body already exists, for instance because someone
 * else wrote it meanwhile.
 */
export function initEmptyLoroBody(view: EditorView): boolean {
  if (view.isDestroyed) return false;

  const state = loroSyncPluginKey.getState(view.state);

  if (!state) return false;

  const body = (
    state.containerId
      ? state.doc.getContainerById(state.containerId)
      : state.doc.getMap('doc')
  ) as LoroMap | undefined;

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
