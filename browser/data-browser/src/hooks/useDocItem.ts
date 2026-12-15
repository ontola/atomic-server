import { useCallback, useSyncExternalStore } from 'react';
import { LoroLoader, dataBrowser, useStore, type Resource } from '@tomic/react';
import { findItemInLoroJson } from '../helpers/tasks/docTask';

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
  // A string, so an unchanged item is the same snapshot.
  const snapshot = useSyncExternalStore(subscribe, () => {
    const resource = store.getResourceLoading(subject);

    if (!resource.hasClasses(dataBrowser.classes.documentV2)) return '';

    const body = resource.loading
      ? undefined
      : resource.getLoroDoc()?.getMap('doc').toJSON();

    return JSON.stringify(
      findItemInLoroJson(body, task) ?? { text: '', checked: false },
    );
  });

  return snapshot ? JSON.parse(snapshot) : undefined;
}
