/**
 * Module-level switch for the Assign dialog, like `shareDialogState.ts`: the
 * "Assign…" action (menu, Cmd+J) opens it without importing the React tree.
 * `AssignDialogHost` is the one listener, mounted once in the app chrome.
 */

type Listener = (subject: string | undefined) => void;

const listeners = new Set<Listener>();

/** Opens the agent picker that assigns someone to `subject`. */
export function openAssignDialog(subject: string): void {
  listeners.forEach(listener => listener(subject));
}

export function subscribeAssignDialog(listener: Listener): () => void {
  listeners.add(listener);

  return () => {
    listeners.delete(listener);
  };
}
