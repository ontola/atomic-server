import { useSyncExternalStore } from 'react';

/**
 * The assigned document item (by its task subject) that something just
 * opened, such as a My tasks row or an assignment notification. The document
 * editor scrolls it into view and highlights it for a moment once it shows
 * it, like `focusComment` for a comment.
 */
let focused: string | undefined;
const listeners = new Set<() => void>();

export function focusDocItem(task: string | undefined): void {
  focused = task;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The task of the item to show, until it was shown. */
export function useFocusedDocItemTask(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => focused,
    () => undefined,
  );
}
