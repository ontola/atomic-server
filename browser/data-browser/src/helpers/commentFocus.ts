import { useSyncExternalStore } from 'react';

/**
 * The comment (an entry id, `<page>#<key>`) that something just opened, such
 * as a My tasks row or an assignment notification. The message with that id
 * scrolls into view and is highlighted for a moment once the chat shows it.
 */
let focused: string | undefined;
const listeners = new Set<() => void>();

export function focusComment(id: string | undefined): void {
  focused = id;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}

/** Whether the message `id` is the one just opened. */
export function useIsFocusedComment(id: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => focused === id,
    () => false,
  );
}
