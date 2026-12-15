import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { LoroLoader, dataBrowser, useStore, type Resource } from '@tomic/react';
import type { LoroDoc } from 'loro-crdt';
import { findItemInLoroJson } from '../helpers/tasks/docTask';

const NOT_FOUND = JSON.stringify({ text: '', checked: false });

/**
 * Reads the item of `task` from a document's Loro state as a string (so an
 * unchanged item is the same snapshot), and reads the body again only once
 * the document changed (its frontiers): a row is asked on every store notify.
 */
export function docItemReader(task: string): (doc?: LoroDoc) => string {
  let last: { doc?: LoroDoc; version: string; snapshot: string } | undefined;

  return doc => {
    const version = doc ? JSON.stringify(doc.frontiers()) : '';

    if (last && last.doc === doc && last.version === version) {
      return last.snapshot;
    }

    const item = doc && findItemInLoroJson(doc.getMap('doc').toJSON(), task);
    last = { doc, version, snapshot: item ? JSON.stringify(item) : NOT_FOUND };

    return last.snapshot;
  };
}

/**
 * The assigned item of `task` in `document` (a document resource): its first
 * line and whether it is checked, following the document as it loads and
 * changes. Undefined when `document` is not a document; an empty text while
 * its body is not loaded or the item is gone.
 */
export function useDocItem(
  document: Resource,
  task: string,
): { text: string; checked: boolean } | undefined {
  const store = useStore();
  const subject = document.subject;
  const read = useMemo(() => docItemReader(task), [task]);
  const subscribe = useCallback(
    (cb: () => void) => {
      const unsubResource = store.subscribe(subject, () => cb());
      const unsubLoro = LoroLoader.onReady(cb);

      return () => {
        unsubResource();
        unsubLoro();
      };
    },
    [store, subject],
  );
  const snapshot = useSyncExternalStore(subscribe, () => {
    const resource = store.getResourceLoading(subject);

    if (!resource.hasClasses(dataBrowser.classes.documentV2)) return '';

    return read(resource.loading ? undefined : resource.getLoroDoc());
  });

  return snapshot ? JSON.parse(snapshot) : undefined;
}
