import { useSyncExternalStore } from 'react';

/**
 * What something just opened, such as a My tasks row or a notification: a
 * comment (its entry id, `<page>#<key>`) or an assigned document item (its
 * task). Once the chat or the document shows it, it scrolls into view and is
 * highlighted for a moment.
 */
let focused: string | undefined;
const listeners = new Set<() => void>();

export function focusItem(id: string | undefined): void {
  focused = id;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** The id of what was just opened, until it was shown. */
export function useFocusedItem(): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => focused,
    () => undefined,
  );
}

/** Whether `id` is what was just opened (a row re-renders only when that
 * changes). */
export function useIsFocusedItem(id: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => focused === id,
    () => false,
  );
}
